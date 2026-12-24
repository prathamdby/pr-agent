import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  REVIEW_POINTER_BODY,
  REVIEW_POINTER_NOTE_LEAD,
  VERIFICATION_STUB_MARKER,
} from "../src/settings/index.ts";
import { LEGACY_REVIEW_POINTER_BODIES } from "../src/settings/index.ts";
import { renderReviewPointerLensMarker } from "../src/review/run/reviewRender.ts";

const [, QUALITY_REVIEW_POINTER_BODY, TESTS_REVIEW_POINTER_BODY] = LEGACY_REVIEW_POINTER_BODIES;

const mocks = vi.hoisted(() => ({
  listReviews: vi.fn(),
  listReviewComments: vi.fn(),
}));

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  installationOctokit: vi.fn(() => ({
    paginate: async (
      route: (params: unknown) => Promise<{ data?: unknown }>,
      params: unknown,
      map?: (response: { data: unknown }, done: () => void) => unknown,
    ) => {
      const response = await route(params);
      const data = response?.data;
      if (map) return map({ ...response, data }, () => undefined);
      return data;
    },
    rest: {
      pulls: {
        listReviews: mocks.listReviews,
        listReviewComments: mocks.listReviewComments,
      },
    },
  })),
}));

import {
  assembleBotReviewThreads,
  classifyReviewLensFromPointerBody,
  fetchBotFindingThreads as fetchBotFindingThreadsFromSurface,
  mapAssembledThreadsToBotFindings,
  parseReviewPointerLensMarker,
  priorFeedbackLensesForSelection,
  type ReviewThreadComment,
} from "../src/review/run/reviewPriorFeedback.ts";
import { createPrSurface, type PrReviewComment } from "../src/github/prSurface.ts";
import {
  renderObjectionAnswerMarker,
  unavailableFindingInventory,
} from "../src/review/findingMarker.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { createFakePrSurface, type FakePrSurfaceEvent } from "./helpers/fakePrSurface.ts";
import { MAX_PRIOR_INLINE_REPLY_CHARS } from "../src/settings/index.ts";
import { unfencedSurface } from "../src/agentWork/writeFence.ts";
import type { ListReviewThreadResolutionResult } from "../src/github/reviewThreadResolution.ts";

describe("classifyReviewLensFromPointerBody", () => {
  it("prefers the HTML lens marker over legacy strings", () => {
    const body = `${REVIEW_POINTER_BODY}\n${renderReviewPointerLensMarker("review-security")}`;
    expect(classifyReviewLensFromPointerBody(body)).toBe("review-security");
  });

  it("recognizes the specialist Files-tab body via the lens marker", () => {
    const body = [
      "> [!NOTE]",
      "> Track this run on the [progress stub](https://example.test#issuecomment-1) in the PR conversation.",
      "",
      "`security` Here's what the security found.",
      renderReviewPointerLensMarker("review"),
    ].join("\n");
    expect(classifyReviewLensFromPointerBody(body)).toBe("review");
  });

  it("classifies legacy pointer strings", () => {
    expect(classifyReviewLensFromPointerBody(REVIEW_POINTER_BODY)).toBe("review");
    expect(classifyReviewLensFromPointerBody(QUALITY_REVIEW_POINTER_BODY)).toBe("review-quality");
    expect(classifyReviewLensFromPointerBody(TESTS_REVIEW_POINTER_BODY)).toBe("review-tests");
  });

  it("returns null for NOTE_LEAD-only bodies", () => {
    expect(classifyReviewLensFromPointerBody(REVIEW_POINTER_NOTE_LEAD)).toBeNull();
  });
});

describe("parseReviewPointerLensMarker", () => {
  it("parses all four lenses from the marker", () => {
    for (const lens of ["review", "review-security", "review-quality", "review-tests"] as const) {
      expect(parseReviewPointerLensMarker(renderReviewPointerLensMarker(lens))).toBe(lens);
    }
  });
});

async function fetchBotFindingThreads(
  botUserId: number,
  publishRecordLenses?: Parameters<
    typeof fetchBotFindingThreadsFromSurface
  >[1]["publishRecordLenses"],
) {
  const listed = await fetchBotFindingThreadsFromSurface(
    createPrSurface({
      mutationBoundary: unfencedSurface(),
      cfg: makeTestConfig(),
      installationId: 1,
      owner: "o",
      repo: "r",
      prNumber: 1,
      installation: { token: "tok", expiresAtTs: Date.now() + 3_600_000, ttlMs: 3_600_000 },
    }),
    {
      botUserId,
      publishRecordLenses,
      inventory: unavailableFindingInventory({ renames: new Map(), deletedPaths: new Set() }),
    },
  );
  return listed.threads;
}

describe("fetchBotFindingThreads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("collects bot-rooted findings for all four lenses including review-tests", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [
        { id: 10, user: { id: 99 }, body: REVIEW_POINTER_BODY },
        { id: 11, user: { id: 99 }, body: QUALITY_REVIEW_POINTER_BODY },
        { id: 12, user: { id: 99 }, body: TESTS_REVIEW_POINTER_BODY },
      ],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 1,
          in_reply_to_id: null,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**P1** · **Null user**\nbody",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/1",
        },
        {
          id: 2,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 7 },
          body: "please fix",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/2",
        },
        {
          id: 3,
          in_reply_to_id: null,
          pull_request_review_id: 12,
          user: { id: 99 },
          body: "**P2** · **Add test**",
          path: "test/app.test.ts",
          line: 1,
          original_line: 1,
          html_url: "https://github.test/3",
        },
      ],
    });

    await expect(fetchBotFindingThreads(99)).resolves.toEqual([
      expect.objectContaining({
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        severity: "P1",
        humanReplies: ["please fix"],
      }),
      expect.objectContaining({
        rootCommentId: 3,
        lens: "review-tests",
        path: "test/app.test.ts",
      }),
    ]);
  });

  it("backfills lens from publish_records when the review body has no lens signal", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [{ id: 20, user: { id: 99 }, body: `${REVIEW_POINTER_NOTE_LEAD}\n\nmore text` }],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 4,
          in_reply_to_id: null,
          pull_request_review_id: 20,
          user: { id: 99 },
          body: "**P1** · **Leak**",
          path: "src/leak.ts",
          line: 2,
          original_line: 2,
          html_url: "https://github.test/4",
        },
      ],
    });

    const publishRecords = new Map<number, "review-security">([[20, "review-security"]]);
    await expect(fetchBotFindingThreads(99, publishRecords)).resolves.toEqual([
      expect.objectContaining({
        rootCommentId: 4,
        lens: "review-security",
      }),
    ]);
  });

  it("excludes reviews with indeterminate lens and no publish_records backfill", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [{ id: 30, user: { id: 99 }, body: REVIEW_POINTER_NOTE_LEAD }],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 5,
          in_reply_to_id: null,
          pull_request_review_id: 30,
          user: { id: 99 },
          body: "**P2** · **Maybe**",
          path: "src/maybe.ts",
          line: 1,
          original_line: 1,
          html_url: "https://github.test/5",
        },
      ],
    });

    await expect(fetchBotFindingThreads(99)).resolves.toEqual([]);
  });

  it("prefers the newest marked verification stub over older marked stubs", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [{ id: 10, user: { id: 99 }, body: REVIEW_POINTER_BODY }],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 1,
          in_reply_to_id: null,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**P1** · **Null user**\nbody",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/1",
        },
        {
          id: 11,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: `${VERIFICATION_STUB_MARKER}\n**Verification**: Still open - old`,
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/11",
        },
        {
          id: 22,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: `${VERIFICATION_STUB_MARKER}\n**Verification**: Still open - new`,
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/22",
        },
      ],
    });

    await expect(fetchBotFindingThreads(99)).resolves.toEqual([
      expect.objectContaining({
        rootCommentId: 1,
        verificationStubCommentId: 22,
      }),
    ]);
  });

  it("falls back to the newest legacy **Verification**: reply when no marker exists", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [{ id: 10, user: { id: 99 }, body: REVIEW_POINTER_BODY }],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 1,
          in_reply_to_id: null,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**P1** · **Null user**\nbody",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/1",
        },
        {
          id: 11,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**Verification**: Still open - old",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/11",
        },
        {
          id: 22,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**Verification**: Dismissed - intentional",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/22",
        },
      ],
    });

    await expect(fetchBotFindingThreads(99)).resolves.toEqual([
      expect.objectContaining({
        rootCommentId: 1,
        verificationStubCommentId: 22,
      }),
    ]);
  });

  it("omits verificationStubCommentId when the thread has no bot verification replies", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [{ id: 10, user: { id: 99 }, body: REVIEW_POINTER_BODY }],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 1,
          in_reply_to_id: null,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**P1** · **Null user**\nbody",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/1",
        },
        {
          id: 2,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 7 },
          body: "please fix",
          path: "src/app.ts",
          line: 5,
          original_line: 5,
          html_url: "https://github.test/2",
        },
      ],
    });

    const threads = await fetchBotFindingThreads(99);
    expect(threads).toEqual([
      expect.objectContaining({
        rootCommentId: 1,
        humanReplies: ["please fix"],
      }),
    ]);
    expect(threads[0]).not.toHaveProperty("verificationStubCommentId");
  });

  it("groups nested replies, keeps bot-only threads, and orders by path then line", async () => {
    mocks.listReviews.mockResolvedValue({
      data: [{ id: 10, user: { id: 99 }, body: REVIEW_POINTER_BODY }],
    });
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 30,
          in_reply_to_id: null,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**P2** · **Later file**",
          path: "src/z.ts",
          line: 9,
          original_line: 9,
          html_url: "https://github.test/30",
        },
        {
          id: 1,
          in_reply_to_id: null,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "**P1** · **Nested**",
          path: "src/a.ts",
          line: 2,
          original_line: 2,
          html_url: "https://github.test/1",
        },
        {
          id: 2,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 7 },
          body: "first human",
          path: "src/a.ts",
          line: 2,
          original_line: 2,
          html_url: "https://github.test/2",
        },
        {
          id: 3,
          in_reply_to_id: 2,
          pull_request_review_id: 10,
          user: { id: 7 },
          body: "nested human",
          path: "src/a.ts",
          line: 2,
          original_line: 2,
          html_url: "https://github.test/3",
        },
        {
          id: 4,
          in_reply_to_id: 1,
          pull_request_review_id: 10,
          user: { id: 99 },
          body: "bot follow-up",
          path: "src/a.ts",
          line: 2,
          original_line: 2,
          html_url: "https://github.test/4",
        },
      ],
    });

    await expect(fetchBotFindingThreads(99)).resolves.toEqual([
      expect.objectContaining({
        rootCommentId: 1,
        path: "src/a.ts",
        line: 2,
        humanReplies: ["first human", "nested human"],
      }),
      expect.objectContaining({
        rootCommentId: 30,
        path: "src/z.ts",
        humanReplies: [],
      }),
    ]);
  });

  it("treats a missing parent as its own root and breaks reply cycles", () => {
    const comments: ReviewThreadComment[] = [
      {
        id: 10,
        inReplyToId: 11,
        pullRequestReviewId: 20,
        userId: 99,
        body: "**P1** · **Cycle**",
        path: "src/a.ts",
        line: 1,
        originalLine: 1,
        htmlUrl: "https://github.test/10",
      },
      {
        id: 11,
        inReplyToId: 10,
        pullRequestReviewId: 20,
        userId: 7,
        body: "human in cycle",
        path: "src/a.ts",
        line: 1,
        originalLine: 1,
        htmlUrl: "https://github.test/11",
      },
      {
        id: 12,
        inReplyToId: 999,
        pullRequestReviewId: 20,
        userId: 99,
        body: "**P2** · **Orphan bot**",
        path: "src/b.ts",
        line: 3,
        originalLine: 3,
        htmlUrl: "https://github.test/12",
      },
    ];
    const assembled = assembleBotReviewThreads(comments, {
      botUserId: 99,
      reviewLenses: new Map([[20, "review"]]),
      allowedLenses: priorFeedbackLensesForSelection("review"),
    });
    expect(mapAssembledThreadsToBotFindings(assembled, 99)).toEqual([
      expect.objectContaining({
        rootCommentId: 10,
        path: "src/a.ts",
        humanReplies: ["human in cycle"],
      }),
      expect.objectContaining({
        rootCommentId: 12,
        path: "src/b.ts",
        humanReplies: [],
      }),
    ]);
  });

  it("truncates human replies and excludes threads whose lens is outside the selection", () => {
    const longReply = "y".repeat(MAX_PRIOR_INLINE_REPLY_CHARS + 8);
    const comments: ReviewThreadComment[] = [
      {
        id: 1,
        inReplyToId: null,
        pullRequestReviewId: 10,
        userId: 99,
        body: "**P1** · **Security**",
        path: "src/sec.ts",
        line: 1,
        originalLine: 1,
        htmlUrl: "https://github.test/1",
      },
      {
        id: 2,
        inReplyToId: 1,
        pullRequestReviewId: 10,
        userId: 7,
        body: longReply,
        path: "src/sec.ts",
        line: 1,
        originalLine: 1,
        htmlUrl: "https://github.test/2",
      },
      {
        id: 3,
        inReplyToId: null,
        pullRequestReviewId: 11,
        userId: 99,
        body: "**P2** · **Quality**",
        path: "src/qual.ts",
        line: 1,
        originalLine: 1,
        htmlUrl: "https://github.test/3",
      },
    ];
    const securityOnly = mapAssembledThreadsToBotFindings(
      assembleBotReviewThreads(comments, {
        botUserId: 99,
        reviewLenses: new Map([
          [10, "review-security"],
          [11, "review-quality"],
        ]),
        allowedLenses: priorFeedbackLensesForSelection("review-security"),
      }),
      99,
    );
    expect(securityOnly).toEqual([
      expect.objectContaining({
        rootCommentId: 1,
        lens: "review-security",
        path: "src/sec.ts",
      }),
    ]);
    expect(securityOnly[0]?.humanReplies[0]).toHaveLength(MAX_PRIOR_INLINE_REPLY_CHARS);
    expect(securityOnly.some((thread) => thread.lens === "review-quality")).toBe(false);
  });
});

const BOT_USER_ID = 99;
const BOT_LOGIN = "pr-agent[bot]";
const FIXED_TIME = "2026-01-01T12:00:00Z";

function reviewComment(
  partial: Partial<PrReviewComment> & Pick<PrReviewComment, "id" | "body">,
): PrReviewComment {
  return {
    inReplyToId: null,
    pullRequestReviewId: 10,
    userId: BOT_USER_ID,
    authorLogin: BOT_LOGIN,
    authorAssociation: "NONE",
    authorType: "Bot",
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
    path: "src/app.ts",
    line: 5,
    originalLine: 5,
    htmlUrl: `https://github.test/r${partial.id}`,
    ...partial,
  };
}

function eventCount(events: readonly FakePrSurfaceEvent[], kind: FakePrSurfaceEvent["kind"]) {
  return events.filter((event) => event.kind === kind).length;
}

function restThreadsFixture() {
  const surface = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
  surface.controls.setPullRequestReviews([
    {
      id: 10,
      userId: BOT_USER_ID,
      authorLogin: BOT_LOGIN,
      body: REVIEW_POINTER_BODY,
      commitId: "head",
      htmlUrl: "https://github.test/review10",
      state: "COMMENTED",
    },
  ]);
  surface.controls.setReviewComments([
    reviewComment({
      id: 100,
      body: "**P1** · **Missing guard**",
    }),
    reviewComment({
      id: 101,
      inReplyToId: 100,
      userId: 7,
      authorLogin: "alice",
      authorAssociation: "OWNER",
      authorType: "User",
      body: "Already guarded on this branch",
      path: null,
      line: null,
      originalLine: null,
    }),
  ]);
  return surface;
}

function inventory() {
  return unavailableFindingInventory({ renames: new Map(), deletedPaths: new Set() });
}

describe("verification prior feedback REST list reuse", () => {
  it("skips listPullRequestReviews when publish records cover bot root reviews", async () => {
    const surface = restThreadsFixture();
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map([[10, "review"]]),
    });

    expect(listed.threads).toEqual([
      expect.objectContaining({
        rootCommentId: 100,
        lens: "review",
        path: "src/app.ts",
        line: 5,
        severity: "P1",
        humanReplies: ["Already guarded on this branch"],
        authorizedReplies: ["Already guarded on this branch"],
      }),
    ]);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(1);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(0);
  });

  it("falls back to listPullRequestReviews when a bot root review has no publish record", async () => {
    const surface = restThreadsFixture();
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map(),
    });

    expect(listed.threads).toHaveLength(1);
    expect(listed.threads[0]?.lens).toBe("review");
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(1);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(1);
  });

  it("falls back when records cover only some bot root reviews", async () => {
    const surface = restThreadsFixture();
    surface.controls.setPullRequestReviews([
      ...(await surface.surface.listPullRequestReviews()),
      {
        id: 11,
        userId: BOT_USER_ID,
        authorLogin: BOT_LOGIN,
        body: REVIEW_POINTER_BODY,
        commitId: "head",
        htmlUrl: "https://github.test/review11",
        state: "COMMENTED",
      },
    ]);
    surface.controls.setReviewComments([
      ...(await surface.surface.listReviewComments()).comments,
      reviewComment({
        id: 200,
        pullRequestReviewId: 11,
        body: "**P2** · **Second finding**",
        path: "src/other.ts",
        line: 9,
        originalLine: 9,
      }),
    ]);
    surface.controls.events.length = 0;
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map([[10, "review"]]),
    });

    expect(listed.threads).toHaveLength(2);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(1);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(1);
  });

  it("keeps parallel listing for review prior feedback without publish records", async () => {
    const surface = restThreadsFixture();
    surface.controls.events.length = 0;
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
    });

    expect(listed.threads).toHaveLength(1);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(1);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(1);
  });
});

describe("verification prior feedback snapshot reuse", () => {
  function richThreadsFixture() {
    const surface = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    surface.controls.setPullRequestReviews([
      {
        id: 10,
        userId: BOT_USER_ID,
        authorLogin: BOT_LOGIN,
        body: REVIEW_POINTER_BODY,
        commitId: "head",
        htmlUrl: "https://github.test/review10",
        state: "COMMENTED",
      },
    ]);
    const objectionAt = "2026-01-01T12:04:30Z";
    surface.controls.setReviewComments([
      reviewComment({
        id: 100,
        body: "**P1** · **Missing guard**",
      }),
      reviewComment({
        id: 101,
        inReplyToId: 100,
        userId: 7,
        authorLogin: "alice",
        authorAssociation: "OWNER",
        authorType: "User",
        createdAt: "2026-01-01T12:01:00Z",
        updatedAt: "2026-01-01T12:01:00Z",
        body: "Already guarded on this branch",
        path: null,
        line: null,
        originalLine: null,
      }),
      reviewComment({
        id: 102,
        inReplyToId: 100,
        userId: 8,
        authorLogin: "bob",
        authorAssociation: "CONTRIBUTOR",
        authorType: "User",
        createdAt: "2026-01-01T12:02:00Z",
        updatedAt: "2026-01-01T12:02:00Z",
        body: "I disagree",
        path: null,
        line: null,
        originalLine: null,
      }),
      reviewComment({
        id: 103,
        inReplyToId: 100,
        userId: 555,
        authorLogin: "zeus-review[bot]",
        authorAssociation: "NONE",
        authorType: "Bot",
        createdAt: "2026-01-01T12:03:00Z",
        updatedAt: "2026-01-01T12:03:00Z",
        body: "Other bot objection",
        path: null,
        line: null,
        originalLine: null,
      }),
      reviewComment({
        id: 104,
        inReplyToId: 100,
        userId: 8,
        authorLogin: "bob",
        authorAssociation: "NONE",
        authorType: "User",
        createdAt: objectionAt,
        updatedAt: objectionAt,
        body: "Another objection",
        path: null,
        line: null,
        originalLine: null,
      }),
      reviewComment({
        id: 105,
        inReplyToId: 100,
        userId: BOT_USER_ID,
        authorLogin: BOT_LOGIN,
        authorType: "Bot",
        createdAt: "2026-01-01T12:05:00Z",
        updatedAt: "2026-01-01T12:05:00Z",
        body: `Answered\n${renderObjectionAnswerMarker(104, objectionAt)}`,
        path: null,
        line: null,
        originalLine: null,
      }),
    ]);
    surface.controls.setThreads(new Map([[100, { threadNodeId: "node-100", isResolved: false }]]));
    return surface;
  }

  async function graphqlStyleSnapshots(
    surface: ReturnType<typeof createFakePrSurface>["surface"],
  ): Promise<ListReviewThreadResolutionResult> {
    const listed = await surface.listInlineReviewThreads();
    return {
      ...listed,
      threads: listed.threads.map((thread) => ({
        ...thread,
        comments: thread.comments.map((comment) =>
          comment.authorType === "Bot" && typeof comment.authorLogin === "string"
            ? { ...comment, authorLogin: comment.authorLogin.replace(/\[bot\]$/, "") }
            : comment,
        ),
      })),
    };
  }

  type Snapshot = ListReviewThreadResolutionResult;

  function mutateComments(
    snapshots: Snapshot,
    mutate: (comment: Snapshot["threads"][number]["comments"][number]) => unknown,
  ): Snapshot {
    return {
      ...snapshots,
      threads: snapshots.threads.map((thread) => ({
        ...thread,
        comments: thread.comments.map(mutate) as Snapshot["threads"][number]["comments"],
      })),
    };
  }

  async function restReference() {
    const surface = richThreadsFixture();
    return fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
    });
  }

  it("builds verification finding threads from complete snapshots with no REST lists", async () => {
    const reference = await restReference();
    expect(reference.threads).toEqual([
      expect.objectContaining({
        rootCommentId: 100,
        severity: "P1",
        authorizedReplies: ["Already guarded on this branch"],
        untrustedReplies: ["I disagree", "Other bot objection", "Another objection"],
        humanReplies: [
          "Already guarded on this branch",
          "I disagree",
          "Other bot objection",
          "Another objection",
        ],
        objections: [
          expect.objectContaining({ commentId: 101, authorized: true }),
          expect.objectContaining({ commentId: 102, authorized: false }),
          expect.objectContaining({
            commentId: 103,
            authorUserId: 555,
            authorType: "Bot",
            association: "NONE",
            authorized: false,
            body: "Other bot objection",
          }),
        ],
      }),
    ]);
    expect(reference.threads[0]?.objections?.some((item) => item.commentId === 104)).toBe(false);

    const surface = richThreadsFixture();
    const snapshots = await graphqlStyleSnapshots(surface.surface);
    surface.controls.events.length = 0;
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map([[10, "review"]]),
      reviewThreadSnapshots: snapshots,
    });

    expect(listed).toEqual(reference);
    expect(listed.reviewCommentsTruncated).toBe(false);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(0);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(0);
  });

  it("lists only reviews when complete snapshots lack publish records", async () => {
    const reference = await restReference();
    const surface = richThreadsFixture();
    const snapshots = await graphqlStyleSnapshots(surface.surface);
    surface.controls.events.length = 0;
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map(),
      reviewThreadSnapshots: snapshots,
    });

    expect(listed).toEqual(reference);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(0);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(1);
  });

  it.each([
    [
      "partial snapshot status",
      (snapshots: Snapshot): Snapshot => ({ ...snapshots, status: "partial" }),
    ],
    ["truncated snapshots", (snapshots: Snapshot): Snapshot => ({ ...snapshots, truncated: true })],
    [
      "incomplete thread comments",
      (snapshots: Snapshot): Snapshot => ({
        ...snapshots,
        threads: snapshots.threads.map((thread) => ({ ...thread, commentsComplete: false })),
      }),
    ],
    [
      "incomplete comment metadata",
      (snapshots: Snapshot): Snapshot =>
        mutateComments(snapshots, (comment) =>
          comment.databaseId === 103 ? { ...comment, metadataComplete: false } : comment,
        ),
    ],
    [
      "missing author association",
      (snapshots: Snapshot): Snapshot =>
        mutateComments(snapshots, (comment) => {
          if (comment.databaseId !== 103) return comment;
          const { authorAssociation: _association, ...rest } = comment;
          return rest;
        }),
    ],
    [
      "missing non-self Bot author id",
      (snapshots: Snapshot): Snapshot =>
        mutateComments(snapshots, (comment) => {
          if (comment.databaseId !== 103) return comment;
          const { authorUserId: _userId, ...rest } = comment;
          return rest;
        }),
    ],
    [
      "missing root review link",
      (snapshots: Snapshot): Snapshot =>
        mutateComments(snapshots, (comment) =>
          comment.databaseId === 100 ? { ...comment, pullRequestReviewId: null } : comment,
        ),
    ],
  ])("falls back to REST when snapshots have %s", async (_name, mutate) => {
    const reference = await restReference();
    const surface = richThreadsFixture();
    const snapshots = mutate(await graphqlStyleSnapshots(surface.surface));
    surface.controls.events.length = 0;
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map([[10, "review"]]),
      reviewThreadSnapshots: snapshots,
    });

    expect(listed).toEqual(reference);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(1);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(0);
  });

  it("falls back to both REST lists when incomplete snapshots also lack records", async () => {
    const reference = await restReference();
    const surface = richThreadsFixture();
    const snapshots = mutateComments(await graphqlStyleSnapshots(surface.surface), (comment) =>
      comment.databaseId === 103 ? { ...comment, authorUserId: undefined } : comment,
    );
    surface.controls.events.length = 0;
    const listed = await fetchBotFindingThreadsFromSurface(surface.surface, {
      botUserId: BOT_USER_ID,
      botLogin: BOT_LOGIN,
      inventory: inventory(),
      publishRecordLenses: new Map(),
      reviewThreadSnapshots: snapshots,
    });

    expect(listed).toEqual(reference);
    expect(eventCount(surface.controls.events, "listReviewComments")).toBe(1);
    expect(eventCount(surface.controls.events, "listPullRequestReviews")).toBe(1);
  });
});
