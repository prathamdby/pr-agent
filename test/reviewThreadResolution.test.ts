import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  graphql: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("../src/github/appAuth.ts", () => ({
  installationOctokit: vi.fn(() => ({
    graphql: mocks.graphql,
  })),
}));

vi.mock("../src/evlog.ts", () => ({
  logWarn: mocks.logWarn,
  logInfo: vi.fn(),
  logError: vi.fn(),
  logDebug: vi.fn(),
}));

import {
  listReviewThreadResolution,
  resolveReviewThread,
  unresolveReviewThread,
  warnReviewThreadResolutionDegraded,
} from "../src/github/reviewThreadResolution.ts";
import { MAX_REVIEW_THREAD_PAGES } from "../src/settings/index.ts";

function page(params: {
  readonly hasNextPage?: boolean;
  readonly endCursor?: string | null;
  readonly nodes: readonly unknown[];
}) {
  return {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: {
            hasNextPage: params.hasNextPage ?? false,
            endCursor: params.endCursor ?? null,
          },
          nodes: params.nodes,
        },
      },
    },
  };
}

describe("review thread resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("paginates thread resolution by root comment database id", async () => {
    mocks.graphql
      .mockResolvedValueOnce(
        page({
          hasNextPage: true,
          endCursor: "c1",
          nodes: [
            {
              id: "node-1",
              isResolved: false,
              comments: { nodes: [{ fullDatabaseId: "123" }] },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        page({
          nodes: [
            {
              id: "node-2",
              isResolved: true,
              comments: { nodes: [{ fullDatabaseId: 456 }] },
            },
          ],
        }),
      );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("ok");
    expect(result.byRootCommentId.get(123)).toEqual({
      threadNodeId: "node-1",
      isResolved: false,
    });
    expect(result.byRootCommentId.get(456)).toEqual({
      threadNodeId: "node-2",
      isResolved: true,
    });
    expect(mocks.graphql).toHaveBeenCalledTimes(2);
  });

  it("classifies reviewThreads 403 as permission_denied without throwing", async () => {
    mocks.graphql.mockRejectedValue(
      Object.assign(new Error("Resource not accessible by integration"), {
        name: "GraphqlResponseError",
        status: 403,
      }),
    );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("permission_denied");
    expect(result.byRootCommentId.size).toBe(0);
    expect(result.warning).toMatch(/reviewThreads/i);
    expect(result.warning).toMatch(/permission/i);
  });

  it("returns partial data when pagination fails after the first page", async () => {
    mocks.graphql
      .mockResolvedValueOnce(
        page({
          hasNextPage: true,
          endCursor: "c1",
          nodes: [
            {
              id: "node-1",
              isResolved: false,
              comments: { nodes: [{ fullDatabaseId: 1 }] },
            },
          ],
        }),
      )
      .mockRejectedValue(new Error("socket hang up"));

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("partial");
    expect(result.byRootCommentId.get(1)).toEqual({
      threadNodeId: "node-1",
      isResolved: false,
    });
    expect(result.warning).toMatch(/pagination failed/i);
  });

  it("marks malformed GraphQL payloads as unavailable", async () => {
    mocks.graphql.mockResolvedValue("not-an-object");

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("unavailable");
    expect(result.byRootCommentId.size).toBe(0);
    expect(result.warning).toMatch(/malformed/i);
  });

  it("skips malformed thread nodes and reports partial when some are usable", async () => {
    mocks.graphql.mockResolvedValue(
      page({
        nodes: [
          { id: 99, isResolved: false, comments: { nodes: [{ fullDatabaseId: 1 }] } },
          {
            id: "node-ok",
            isResolved: true,
            comments: { nodes: [{ fullDatabaseId: 2 }] },
          },
        ],
      }),
    );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("partial");
    expect(result.byRootCommentId.get(2)).toEqual({
      threadNodeId: "node-ok",
      isResolved: true,
    });
    expect(result.byRootCommentId.has(1)).toBe(false);
  });

  it("resolves review threads by GraphQL node id", async () => {
    mocks.graphql.mockResolvedValue({
      resolveReviewThread: { thread: { id: "node-1", isResolved: true } },
    });

    await resolveReviewThread("tok", "node-1");

    expect(mocks.graphql.mock.calls[0]?.[1]).toEqual({ threadId: "node-1" });
  });

  it.each(["returned", "thrown"])(
    "rejects structured HTTP-200 resolution denial (%s)",
    async (mode) => {
      const response = {
        data: { resolveReviewThread: null },
        errors: [{ type: "FORBIDDEN", path: ["resolveReviewThread"], message: "Denied" }],
      };
      if (mode === "returned") mocks.graphql.mockResolvedValue(response);
      else
        mocks.graphql.mockRejectedValue(
          Object.assign(new Error("Denied"), response, { status: 200 }),
        );
      await expect(resolveReviewThread("tok", "node-1")).rejects.toMatchObject({
        code: "github.review_thread_resolution_denied",
        context: { mutationAccepted: false, threadNodeId: "node-1" },
        message: expect.stringMatching(/Contents write.*accept the updated permissions/),
      });
    },
  );

  it.each(["returned", "thrown"])(
    "rejects structured HTTP-200 unresolution denial (%s)",
    async (mode) => {
      const response = {
        data: { unresolveReviewThread: null },
        errors: [{ type: "FORBIDDEN", path: ["unresolveReviewThread"], message: "Denied" }],
      };
      if (mode === "returned") mocks.graphql.mockResolvedValue(response);
      else
        mocks.graphql.mockRejectedValue(
          Object.assign(new Error("Denied"), response, { status: 200 }),
        );
      await expect(unresolveReviewThread("tok", "node-1")).rejects.toMatchObject({
        code: "github.review_thread_resolution_denied",
        context: { mutationAccepted: false, threadNodeId: "node-1" },
      });
    },
  );

  it.each([
    {
      data: { resolveReviewThread: null },
      errors: [{ type: "RATE_LIMITED", path: ["resolveReviewThread"] }],
    },
    {
      data: { resolveReviewThread: null },
      errors: [{ message: "Resource not accessible by integration" }],
    },
    {
      data: { resolveReviewThread: { thread: { id: "node-1", isResolved: true } } },
      errors: [{ type: "FORBIDDEN", path: ["resolveReviewThread"] }],
    },
    {
      data: { resolveReviewThread: null },
      errors: [{ type: "FORBIDDEN", path: ["otherMutation"] }],
    },
  ])("does not prove permanent nonacceptance from ambiguous GraphQL evidence", async (response) => {
    const error = Object.assign(new Error("GraphQL failed"), response, { status: 200 });
    mocks.graphql.mockRejectedValue(error);
    await expect(resolveReviewThread("tok", "node-1")).rejects.toBe(error);
  });

  it("does not deny positive mutation data returned without a response envelope", async () => {
    mocks.graphql.mockResolvedValue({
      resolveReviewThread: { thread: { id: "node-1", isResolved: true } },
      errors: [{ type: "FORBIDDEN", path: ["resolveReviewThread"] }],
    });
    await expect(resolveReviewThread("tok", "node-1")).resolves.toBeUndefined();
  });

  it("recognizes an authoritative scoped denial with absent data", async () => {
    mocks.graphql.mockRejectedValue(
      Object.assign(new Error("Denied"), {
        errors: [{ extensions: { code: "FORBIDDEN" }, path: ["resolveReviewThread"] }],
        data: undefined,
        status: 200,
      }),
    );
    await expect(resolveReviewThread("tok", "node-1")).rejects.toMatchObject({
      code: "github.review_thread_resolution_denied",
    });
  });

  it("does not claim success for returned rate-limit or malformed mutation responses", async () => {
    mocks.graphql.mockResolvedValue({
      data: null,
      errors: [{ type: "RATE_LIMITED", path: ["resolveReviewThread"] }],
    });
    await expect(resolveReviewThread("tok", "node-1")).rejects.not.toMatchObject({
      code: "github.review_thread_resolution_denied",
    });
    mocks.graphql.mockResolvedValue({});
    await expect(resolveReviewThread("tok", "node-1")).rejects.toThrow(/did not confirm/);
  });

  it("warnReviewThreadResolutionDegraded logs once for non-ok status", () => {
    warnReviewThreadResolutionDegraded(
      {
        byRootCommentId: new Map(),
        threads: [],
        status: "permission_denied",
        warning: "grant permission",
      },
      { workItemId: "wi-1" },
    );

    expect(mocks.logWarn).toHaveBeenCalledWith(
      "review_threads_resolution_degraded",
      expect.objectContaining({
        workItemId: "wi-1",
        status: "permission_denied",
        warning: "grant permission",
      }),
    );
  });

  it("caps reviewThreads pagination and reports truncated partial coverage", async () => {
    mocks.graphql.mockImplementation(async (_query: string, vars: { cursor?: string | null }) => {
      const pageIndex = vars.cursor == null ? 0 : Number(vars.cursor.replace("c", "")) + 1;
      return page({
        hasNextPage: true,
        endCursor: `c${pageIndex}`,
        nodes: [
          {
            id: `node-${pageIndex}`,
            isResolved: false,
            comments: { nodes: [{ fullDatabaseId: pageIndex + 1 }] },
          },
        ],
      });
    });

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("partial");
    expect(result.truncated).toBe(true);
    expect(result.warning).toMatch(/capped/i);
    expect(mocks.graphql).toHaveBeenCalledTimes(MAX_REVIEW_THREAD_PAGES);
    expect(result.byRootCommentId.size).toBe(MAX_REVIEW_THREAD_PAGES);
  });

  it("paginates nested review thread comments past the first 100 via endCursor", async () => {
    mocks.graphql
      .mockResolvedValueOnce(
        page({
          nodes: [
            {
              id: "node-big",
              isResolved: false,
              comments: {
                totalCount: 102,
                pageInfo: { hasNextPage: true, endCursor: "comment-c1" },
                nodes: [
                  { fullDatabaseId: 1001, author: { login: "bot" }, body: "root" },
                  { fullDatabaseId: 1002, author: { login: "alice" }, body: "reply 1" },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce({
        node: {
          comments: {
            totalCount: 102,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ fullDatabaseId: 1102, author: { login: "bob" }, body: "reply 101" }],
          },
        },
      });

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("ok");
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.comments.map((c) => c.databaseId)).toEqual([1001, 1002, 1102]);
    expect(mocks.graphql).toHaveBeenCalledTimes(2);
  });

  it("marks commentsComplete false when hasNextPage is true without an endCursor", async () => {
    mocks.graphql.mockResolvedValueOnce(
      page({
        nodes: [
          {
            id: "node-nocursor",
            isResolved: false,
            comments: {
              totalCount: 1,
              pageInfo: { hasNextPage: true, endCursor: null },
              nodes: [{ fullDatabaseId: 2001, author: { login: "bot" }, body: "root" }],
            },
          },
        ],
      }),
    );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.threads[0]?.commentsComplete).toBe(false);
  });

  it("logs a warning when paginating remaining thread comments fails", async () => {
    mocks.graphql
      .mockResolvedValueOnce(
        page({
          nodes: [
            {
              id: "node-fail-page",
              isResolved: false,
              comments: {
                totalCount: 102,
                pageInfo: { hasNextPage: true, endCursor: "comment-c1" },
                nodes: [{ fullDatabaseId: 3001, author: { login: "bot" }, body: "root" }],
              },
            },
          ],
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("Bad Gateway"), {
          status: 502,
        }),
      );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.threads[0]?.commentsComplete).toBe(false);
    expect(mocks.logWarn).toHaveBeenCalledWith(
      "review_thread_comments_pagination_failed",
      expect.objectContaining({
        threadNodeId: "node-fail-page",
        page: 1,
        errorKind: "server_error",
        httpStatus: 502,
      }),
    );
  });

  it("does not misclassify secondary rate limit responses as permission denials", async () => {
    mocks.graphql.mockResolvedValueOnce({
      message: "You have exceeded a secondary rate limit",
      status: 403,
      data: { resolveReviewThread: null },
      errors: [
        {
          type: "FORBIDDEN",
          path: ["resolveReviewThread"],
        },
      ],
    });

    await expect(resolveReviewThread("tok", "PRRT_99")).rejects.toThrow(
      "GitHub did not confirm review-thread resolution",
    );
  });
  it("parses prior-feedback actor metadata and review links", async () => {
    mocks.graphql.mockResolvedValueOnce(
      page({
        nodes: [
          {
            id: "node-meta",
            isResolved: false,
            path: "src/app.ts",
            line: 5,
            originalLine: 5,
            comments: {
              totalCount: 1,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  fullDatabaseId: 100,
                  authorAssociation: "NONE",
                  body: "**P1** · **Missing guard**",
                  createdAt: "2026-01-01T12:00:00Z",
                  updatedAt: "2026-01-01T12:00:00Z",
                  url: "https://github.test/r100",
                  author: { __typename: "Bot", login: "pr-agent", databaseId: 230910855 },
                  pullRequestReview: { databaseId: 10 },
                },
              ],
            },
          },
        ],
      }),
    );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("ok");
    expect(result.threads[0]?.commentsComplete).toBe(true);
    expect(result.threads[0]?.comments[0]).toMatchObject({
      databaseId: 100,
      authorLogin: "pr-agent",
      authorAssociation: "NONE",
      authorType: "Bot",
      authorUserId: 230910855,
      pullRequestReviewId: 10,
      metadataComplete: true,
    });
  });

  it("marks comment metadata incomplete when actor fields are missing", async () => {
    mocks.graphql.mockResolvedValueOnce(
      page({
        nodes: [
          {
            id: "node-missing-meta",
            isResolved: false,
            path: "src/app.ts",
            line: 5,
            comments: {
              totalCount: 1,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  fullDatabaseId: 101,
                  body: "**P1** · **Missing metadata**",
                  createdAt: "2026-01-01T12:00:00Z",
                  updatedAt: "2026-01-01T12:00:00Z",
                  url: "https://github.test/r101",
                  author: { login: "alice" },
                },
              ],
            },
          },
        ],
      }),
    );

    const result = await listReviewThreadResolution("tok", "o", "r", 1);

    expect(result.status).toBe("ok");
    expect(result.threads[0]?.comments[0]?.metadataComplete).toBe(false);
    expect(result.threads[0]?.comments[0]?.authorType).toBeUndefined();
    expect(result.threads[0]?.comments[0]?.authorUserId).toBeUndefined();
    expect(result.threads[0]?.comments[0]?.pullRequestReviewId).toBeUndefined();
  });
});
