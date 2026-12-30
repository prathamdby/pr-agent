import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestConfig } from "./helpers/config.ts";

const mocks = vi.hoisted(() => ({
  createForIssue: vi.fn(),
  listForIssue: vi.fn(),
  deleteForIssue: vi.fn(),
  createForIssueComment: vi.fn(),
  listForIssueComment: vi.fn(),
  deleteForIssueComment: vi.fn(),
  createForPullRequestReviewComment: vi.fn(),
  listForPullRequestReviewComment: vi.fn(),
  deleteForPullRequestComment: vi.fn(),
  listReviewComments: vi.fn(),
  updatePull: vi.fn(),
  createReplyForReviewComment: vi.fn(),
  listPullRequestsAssociatedWithCommit: vi.fn(),
  getUserById: vi.fn(),
  getComment: vi.fn(),
  getReviewComment: vi.fn(),
  logDebug: vi.fn(),
  logWarn: vi.fn(),
  httpStatus: vi.fn(),
  getAppBotIdentity: vi.fn(async () => ({ userId: 999, login: "pr-agent[bot]" })),
}));

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  getAppBotIdentity: mocks.getAppBotIdentity,
  installationOctokit: () => {
    const rest = {
      pulls: {
        update: mocks.updatePull,
        createReplyForReviewComment: mocks.createReplyForReviewComment,
        listReviewComments: mocks.listReviewComments,
        getReviewComment: mocks.getReviewComment,
      },
      issues: {
        getComment: mocks.getComment,
      },
      repos: {
        listPullRequestsAssociatedWithCommit: mocks.listPullRequestsAssociatedWithCommit,
      },
      users: {
        getById: mocks.getUserById,
      },
      reactions: {
        createForIssue: mocks.createForIssue,
        listForIssue: mocks.listForIssue,
        deleteForIssue: mocks.deleteForIssue,
        createForIssueComment: mocks.createForIssueComment,
        listForIssueComment: mocks.listForIssueComment,
        deleteForIssueComment: mocks.deleteForIssueComment,
        createForPullRequestReviewComment: mocks.createForPullRequestReviewComment,
        listForPullRequestReviewComment: mocks.listForPullRequestReviewComment,
        deleteForPullRequestComment: mocks.deleteForPullRequestComment,
      },
    };
    return {
      rest,
      paginate: async (
        fn: (opts: unknown) => Promise<{ data?: unknown }>,
        opts: unknown,
        map?: (response: { data: unknown }, done: () => void) => unknown,
      ) => {
        const result = await fn(opts);
        const raw = result?.data;
        const data = Array.isArray(raw) ? raw : raw;
        if (map) return map({ ...result, data }, () => undefined);
        return data;
      },
    };
  },
}));

vi.mock("../src/evlog.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/evlog.ts")>();
  return { ...actual, logDebug: mocks.logDebug, logWarn: mocks.logWarn };
});

vi.mock("../src/github/githubErrors.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/githubErrors.ts")>()),
  httpStatus: mocks.httpStatus,
}));

import { createPrSurface } from "../src/github/prSurface.ts";
import { unfencedSurface } from "../src/agentWork/writeFence.ts";
import {
  availableInstallationCapabilities,
  createReviewCapabilityPolicy,
} from "../src/github/installationCapabilities.ts";
import {
  GITHUB_REACTION_EYES,
  GITHUB_REACTION_MINUS_ONE,
  GITHUB_REACTION_PLUS_ONE,
} from "../src/settings/index.ts";

const BOT_USER_ID = 999;

function prSurface() {
  return createPrSurface({
    mutationBoundary: unfencedSurface(),
    cfg: makeTestConfig(),
    installationId: 1,
    owner: "o",
    repo: "r",
    prNumber: 7,
    installation: {
      token: "tok",
      expiresAtTs: Date.now() + 3_600_000,
      ttlMs: 3_600_000,
    },
    capabilities: createReviewCapabilityPolicy(
      availableInstallationCapabilities({ appId: "1", installationId: 1, owner: "o", repo: "r" }),
    ),
  });
}

describe("PrSurface acknowledgement reactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAppBotIdentity.mockResolvedValue({ userId: BOT_USER_ID, login: "pr-agent[bot]" });
    mocks.listForIssue.mockResolvedValue({ data: [] });
    mocks.createForIssue.mockResolvedValue({});
    mocks.deleteForIssue.mockResolvedValue({});
    mocks.getComment.mockResolvedValue({
      data: {
        id: 55,
        issue_url: "https://api.github.com/repos/o/r/issues/7",
        user: { id: BOT_USER_ID },
      },
    });
    mocks.getReviewComment.mockResolvedValue({
      data: {
        id: 66,
        pull_request_url: "https://api.github.com/repos/o/r/pulls/7",
        user: { id: BOT_USER_ID },
      },
    });
  });

  it("posts the requested reaction content", async () => {
    mocks.createForIssue.mockResolvedValue({});
    await prSurface().setAcknowledgementReaction(
      [{ kind: "pr", prNumber: 7 }],
      GITHUB_REACTION_PLUS_ONE,
    );
    expect(mocks.createForIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 7,
        content: GITHUB_REACTION_PLUS_ONE,
      }),
    );
  });

  it("debug-logs suppressed 403 errors", async () => {
    mocks.createForIssue.mockRejectedValue(new Error("forbidden"));
    mocks.httpStatus.mockReturnValue(403);

    await expect(
      prSurface().setAcknowledgementReaction([{ kind: "pr", prNumber: 7 }], GITHUB_REACTION_EYES),
    ).resolves.toBeUndefined();

    expect(mocks.logDebug).toHaveBeenCalledWith(
      "reaction_suppressed_forbidden",
      expect.objectContaining({
        owner: "o",
        repo: "r",
        target: { kind: "pr", prNumber: 7 },
        reaction: GITHUB_REACTION_EYES,
        status: 403,
      }),
    );
  });

  it("keeps 422 silent", async () => {
    mocks.createForIssue.mockRejectedValue(new Error("already reacted"));
    mocks.httpStatus.mockReturnValue(422);

    await expect(
      prSurface().setAcknowledgementReaction([{ kind: "pr", prNumber: 7 }], GITHUB_REACTION_EYES),
    ).resolves.toBeUndefined();

    expect(mocks.logDebug).not.toHaveBeenCalled();
  });

  it("continues when one target fails", async () => {
    mocks.listForIssue
      .mockResolvedValueOnce({ data: [] })
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ data: [] });
    mocks.httpStatus.mockReturnValue(500);

    await expect(
      prSurface().setAcknowledgementReaction(
        [
          { kind: "pr", prNumber: 7 },
          { kind: "pr", prNumber: 7 },
          { kind: "pr", prNumber: 7 },
        ],
        GITHUB_REACTION_PLUS_ONE,
      ),
    ).resolves.toBeUndefined();

    expect(mocks.listForIssue).toHaveBeenCalledTimes(3);
    expect(mocks.logDebug).toHaveBeenCalledWith(
      "ack_reaction_failed",
      expect.objectContaining({ reaction: GITHUB_REACTION_PLUS_ONE }),
    );
  });

  it("accepts human-authored comments on the bound pull request for acknowledgement reactions", async () => {
    mocks.getComment.mockResolvedValue({
      data: {
        id: 55,
        issue_url: "https://api.github.com/repos/o/r/issues/7",
        user: { id: 1234 },
      },
    });
    mocks.getReviewComment.mockResolvedValue({
      data: {
        id: 66,
        pull_request_url: "https://api.github.com/repos/o/r/pulls/7",
        user: { id: 1234 },
      },
    });
    mocks.listForIssueComment.mockResolvedValue({ data: [] });
    mocks.createForIssueComment.mockResolvedValue({});
    mocks.listForPullRequestReviewComment.mockResolvedValue({ data: [] });
    mocks.createForPullRequestReviewComment.mockResolvedValue({});

    await prSurface().setAcknowledgementReaction(
      [
        { kind: "issueComment", commentId: 55 },
        { kind: "reviewComment", commentId: 66 },
      ],
      GITHUB_REACTION_PLUS_ONE,
    );

    expect(mocks.createForIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 55, content: GITHUB_REACTION_PLUS_ONE }),
    );
    expect(mocks.createForPullRequestReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 66, content: GITHUB_REACTION_PLUS_ONE }),
    );
  });

  it("rejects acknowledgement reactions for comments on another pull request", async () => {
    mocks.getComment.mockResolvedValueOnce({
      data: {
        id: 55,
        issue_url: "https://api.github.com/repos/o/r/issues/8",
        user: { id: 1234 },
      },
    });
    await expect(
      prSurface().setAcknowledgementReaction(
        [{ kind: "issueComment", commentId: 55 }],
        GITHUB_REACTION_PLUS_ONE,
      ),
    ).rejects.toThrow(/bound pull request/i);
    expect(mocks.createForIssueComment).not.toHaveBeenCalled();

    mocks.getReviewComment.mockResolvedValueOnce({
      data: {
        id: 66,
        pull_request_url: "https://api.github.com/repos/o/r/pulls/8",
        user: { id: 1234 },
      },
    });
    await expect(
      prSurface().setAcknowledgementReaction(
        [{ kind: "reviewComment", commentId: 66 }],
        GITHUB_REACTION_PLUS_ONE,
      ),
    ).rejects.toThrow(/bound pull request/i);
    expect(mocks.createForPullRequestReviewComment).not.toHaveBeenCalled();
  });

  it("replaces eyes with plus-one atomically for the bot", async () => {
    mocks.listForIssue.mockResolvedValue({
      data: [
        { id: 11, content: GITHUB_REACTION_EYES, user: { id: BOT_USER_ID } },
        { id: 12, content: "heart", user: { id: BOT_USER_ID } },
        { id: 13, content: GITHUB_REACTION_EYES, user: { id: 42 } },
      ],
    });

    await prSurface().setAcknowledgementReaction(
      [{ kind: "pr", prNumber: 7 }],
      GITHUB_REACTION_PLUS_ONE,
    );

    expect(mocks.deleteForIssue).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 7, reaction_id: 11 }),
    );
    expect(mocks.deleteForIssue).not.toHaveBeenCalledWith(
      expect.objectContaining({ reaction_id: 12 }),
    );
    expect(mocks.deleteForIssue).not.toHaveBeenCalledWith(
      expect.objectContaining({ reaction_id: 13 }),
    );
    expect(mocks.createForIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        issue_number: 7,
        content: GITHUB_REACTION_PLUS_ONE,
      }),
    );
  });

  it("replaces eyes with minus-one on failure without stacking", async () => {
    mocks.listForIssue.mockResolvedValue({
      data: [{ id: 21, content: GITHUB_REACTION_EYES, user: { id: BOT_USER_ID } }],
    });

    await prSurface().setAcknowledgementReaction(
      [{ kind: "pr", prNumber: 7 }],
      GITHUB_REACTION_MINUS_ONE,
    );

    expect(mocks.deleteForIssue).toHaveBeenCalledWith(expect.objectContaining({ reaction_id: 21 }));
    expect(mocks.createForIssue).toHaveBeenCalledWith(
      expect.objectContaining({ content: GITHUB_REACTION_MINUS_ONE }),
    );
  });

  it("skips create when the desired lifecycle reaction already exists", async () => {
    mocks.listForIssue.mockResolvedValue({
      data: [{ id: 31, content: GITHUB_REACTION_PLUS_ONE, user: { id: BOT_USER_ID } }],
    });

    await prSurface().setAcknowledgementReaction(
      [{ kind: "pr", prNumber: 7 }],
      GITHUB_REACTION_PLUS_ONE,
    );

    expect(mocks.createForIssue).not.toHaveBeenCalled();
    expect(mocks.deleteForIssue).not.toHaveBeenCalled();
  });

  it("creates without deletes when bot identity is unavailable", async () => {
    mocks.getAppBotIdentity.mockRejectedValue(new Error("no bot"));

    await prSurface().setAcknowledgementReaction(
      [{ kind: "pr", prNumber: 7 }],
      GITHUB_REACTION_PLUS_ONE,
    );

    expect(mocks.listForIssue).not.toHaveBeenCalled();
    expect(mocks.deleteForIssue).not.toHaveBeenCalled();
    expect(mocks.createForIssue).toHaveBeenCalledWith(
      expect.objectContaining({ content: GITHUB_REACTION_PLUS_ONE }),
    );
  });

  it("replaces eyes on an issueComment target", async () => {
    mocks.listForIssueComment.mockResolvedValue({
      data: [{ id: 41, content: GITHUB_REACTION_EYES, user: { id: BOT_USER_ID } }],
    });
    mocks.createForIssueComment.mockResolvedValue({});
    mocks.deleteForIssueComment.mockResolvedValue({});

    await prSurface().setAcknowledgementReaction(
      [{ kind: "issueComment", commentId: 55 }],
      GITHUB_REACTION_PLUS_ONE,
    );

    expect(mocks.listForIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 55 }),
    );
    expect(mocks.deleteForIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 55, reaction_id: 41 }),
    );
    expect(mocks.createForIssueComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 55, content: GITHUB_REACTION_PLUS_ONE }),
    );
  });

  it("replaces eyes on a reviewComment target", async () => {
    mocks.listForPullRequestReviewComment.mockResolvedValue({
      data: [{ id: 51, content: GITHUB_REACTION_EYES, user: { id: BOT_USER_ID } }],
    });
    mocks.createForPullRequestReviewComment.mockResolvedValue({});
    mocks.deleteForPullRequestComment.mockResolvedValue({});

    await prSurface().setAcknowledgementReaction(
      [{ kind: "reviewComment", commentId: 66 }],
      GITHUB_REACTION_PLUS_ONE,
    );

    expect(mocks.listForPullRequestReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 66 }),
    );
    expect(mocks.deleteForPullRequestComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 66, reaction_id: 51 }),
    );
    expect(mocks.createForPullRequestReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 66, content: GITHUB_REACTION_PLUS_ONE }),
    );
  });

  it("logs and continues when a deleteReaction fails during replacement", async () => {
    mocks.listForIssue.mockResolvedValue({
      data: [
        { id: 61, content: GITHUB_REACTION_EYES, user: { id: BOT_USER_ID } },
        { id: 62, content: GITHUB_REACTION_MINUS_ONE, user: { id: BOT_USER_ID } },
      ],
    });
    mocks.createForIssue.mockResolvedValue({});
    mocks.deleteForIssue
      .mockRejectedValueOnce(new Error("delete failed"))
      .mockResolvedValueOnce({});
    mocks.httpStatus.mockReturnValue(500);

    await expect(
      prSurface().setAcknowledgementReaction(
        [{ kind: "pr", prNumber: 7 }],
        GITHUB_REACTION_PLUS_ONE,
      ),
    ).resolves.toBeUndefined();

    expect(mocks.logDebug).toHaveBeenCalledWith(
      "ack_reaction_failed",
      expect.objectContaining({ reaction: GITHUB_REACTION_PLUS_ONE }),
    );
    expect(mocks.createForIssue).not.toHaveBeenCalled();
  });

  it("keeps capability-gated reactions best-effort and raises only confirmed denials", async () => {
    const deny = vi.fn(async () => undefined);
    const policy = createReviewCapabilityPolicy(
      availableInstallationCapabilities({ appId: "1", installationId: 1, owner: "o", repo: "r" }),
      deny,
    );
    const gated = createPrSurface({
      mutationBoundary: unfencedSurface(),
      cfg: makeTestConfig(),
      installationId: 1,
      owner: "o",
      repo: "r",
      prNumber: 7,
      installation: { token: "tok", expiresAtTs: Date.now() + 3_600_000, ttlMs: 3_600_000 },
      capabilities: policy,
    });
    mocks.listForIssue
      .mockRejectedValueOnce(new Error("server error"))
      .mockResolvedValueOnce({ data: [] });
    mocks.httpStatus.mockReturnValue(500);
    await expect(
      gated.setAcknowledgementReaction(
        [
          { kind: "pr", prNumber: 7 },
          { kind: "pr", prNumber: 7 },
        ],
        GITHUB_REACTION_EYES,
      ),
    ).resolves.toBeUndefined();
    expect(mocks.createForIssue).toHaveBeenCalledTimes(1);
    expect(deny).not.toHaveBeenCalled();

    mocks.createForIssue.mockRejectedValueOnce(new Error("Resource not accessible by integration"));
    mocks.httpStatus.mockReturnValue(403);
    await expect(
      gated.setAcknowledgementReaction([{ kind: "pr", prNumber: 7 }], GITHUB_REACTION_EYES),
    ).rejects.toMatchObject({ code: "github.essential_access_denied" });
    expect(deny).toHaveBeenCalledWith("reactionsWrite");
  });
});

describe("PrSurface listReviewComments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps a null user to null without authorType and keeps bot user fields", async () => {
    mocks.listReviewComments.mockResolvedValue({
      data: [
        {
          id: 10,
          in_reply_to_id: null,
          pull_request_review_id: 5,
          user: null,
          author_association: "NONE",
          body: "ghost comment",
          path: "src/x.ts",
          line: 3,
          original_line: 3,
          html_url: "https://github.com/o/r/pull/7#discussion_r10",
          created_at: "2026-05-16T06:33:46Z",
          updated_at: "2026-05-16T06:33:46Z",
        },
        {
          id: 11,
          in_reply_to_id: 10,
          pull_request_review_id: 5,
          user: { id: 42, login: "dependabot[bot]", type: "Bot" },
          author_association: "NONE",
          body: "bot comment",
          path: "src/x.ts",
          line: 4,
          original_line: 4,
          html_url: "https://github.com/o/r/pull/7#discussion_r11",
          created_at: "2026-05-16T06:34:00Z",
          updated_at: "2026-05-16T06:34:00Z",
        },
      ],
    });

    const { comments } = await prSurface().listReviewComments();

    expect(comments).toHaveLength(2);
    const ghost = comments[0];
    if (ghost == null) throw new Error("expected deleted-user review comment");
    expect(ghost).toMatchObject({
      id: 10,
      userId: null,
      authorLogin: "unknown",
      authorAssociation: "NONE",
      body: "ghost comment",
    });
    expect("authorType" in ghost).toBe(false);
    expect(comments[1]).toMatchObject({
      id: 11,
      inReplyToId: 10,
      userId: 42,
      authorLogin: "dependabot[bot]",
      authorType: "Bot",
      authorAssociation: "NONE",
      body: "bot comment",
    });
  });
});

describe("PrSurface updatePullRequest", () => {
  it("sends exactly the merged title and body for the bound pull request", async () => {
    mocks.updatePull.mockResolvedValue({ data: {} });

    await expect(prSurface().updatePullRequest({ title: "T", body: "B" })).resolves.toEqual({
      prNumber: 7,
    });

    expect(mocks.updatePull).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      pull_number: 7,
      title: "T",
      body: "B",
    });
  });
});

describe("PrSurface listPullsForHead", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps same-repo pulls case-insensitively and drops foreign or malformed base.repo entries", async () => {
    mocks.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [
        { number: 1, base: { repo: { owner: { login: "o" }, name: "r" } } },
        { number: 2, base: { repo: { owner: { login: "O" }, name: "R" } } },
        { number: 3, base: { repo: { owner: { login: "upstream" }, name: "r" } } },
        { number: 4, base: { repo: { owner: { login: "o" }, name: "other" } } },
        { number: 5 },
        { number: 6, base: {} },
        { number: 7, base: { repo: { name: "r" } } },
      ],
    });

    await expect(prSurface().listPullsForHead("abc123")).resolves.toEqual([
      { number: 1 },
      { number: 2 },
    ]);
    expect(mocks.listPullRequestsAssociatedWithCommit).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      commit_sha: "abc123",
      per_page: 100,
    });
  });

  it("disables octokit retries for marked inline review replies", async () => {
    mocks.createReplyForReviewComment.mockResolvedValueOnce({ data: { id: 42 } });
    const marker = "<!-- pr-agent:operation-intent 0123456789abcdef01234567 -->";
    await prSurface().replyAt(
      { kind: "inlineReviewThread", prNumber: 7, inReplyToCommentId: 11 },
      `hello\n${marker}`,
    );
    expect(mocks.createReplyForReviewComment).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "o",
        repo: "r",
        pull_number: 7,
        comment_id: 11,
        request: { retries: 0 },
      }),
    );
  });
});

describe("PrSurface lookupGitHubUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("logs warn for non-404 failures and debug for 404 while returning null", async () => {
    mocks.httpStatus.mockReturnValueOnce(503);
    mocks.getUserById.mockRejectedValueOnce(
      Object.assign(new Error("Service Unavailable"), { status: 503 }),
    );
    await expect(prSurface().lookupGitHubUser(123)).resolves.toBeNull();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      "github_user_lookup_failed",
      expect.objectContaining({
        owner: "o",
        repo: "r",
        prNumber: 7,
        userId: 123,
        errorKind: "server_error",
        httpStatus: 503,
      }),
    );

    mocks.httpStatus.mockReturnValueOnce(404);
    mocks.getUserById.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
    await expect(prSurface().lookupGitHubUser(456)).resolves.toBeNull();
    expect(mocks.logDebug).toHaveBeenCalledWith(
      "github_user_lookup_failed",
      expect.objectContaining({
        owner: "o",
        repo: "r",
        prNumber: 7,
        userId: 456,
        errorKind: "not_found",
        httpStatus: 404,
      }),
    );
  });
});
