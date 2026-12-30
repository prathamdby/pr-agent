import { describe, expect, it, vi, beforeEach } from "vitest";
import { REVIEW_SUMMARY_SENTINEL } from "../src/review/reviewSchema.ts";
import {
  CHECK_RUNS_MAX_PAGES,
  CHECK_RUNS_PAGE_SIZE,
  COMMENTS_PAGE_SIZE,
} from "../src/settings/index.ts";

const {
  getComment,
  listComments,
  updateComment,
  createCheckRun,
  updateCheckRun,
  listCheckRunsForRef,
  listLabelsOnIssue,
  createReview,
  dismissReview,
  listReviews,
  installationOctokit,
} = vi.hoisted(() => {
  const getComment = vi.fn();
  const listComments = vi.fn();
  const updateComment = vi.fn();
  const createCheckRun = vi.fn();
  const updateCheckRun = vi.fn();
  const listCheckRunsForRef = vi.fn();
  const listLabelsOnIssue = vi.fn();
  const createReview = vi.fn();
  const dismissReview = vi.fn();
  const listReviews = vi.fn();
  const installationOctokit = vi.fn(() => ({
    paginate: async (
      route: (params: unknown) => Promise<{ data?: unknown }>,
      params: unknown,
      map?: (response: { data: unknown }, done: () => void) => unknown,
    ) => {
      const read = (raw: unknown): unknown => {
        if (Array.isArray(raw) || raw == null || typeof raw !== "object") return raw;
        if ("check_runs" in raw) return raw.check_runs;
        if ("workflow_runs" in raw) return raw.workflow_runs;
        if ("jobs" in raw) return raw.jobs;
        return raw;
      };
      if (!map) return read((await route(params))?.data);
      const base = params != null && typeof params === "object" ? params : {};
      const perPage = "per_page" in base && typeof base.per_page === "number" ? base.per_page : 100;
      const items: unknown[] = [];
      for (let page = 1; page <= 20; page += 1) {
        let stop = false;
        const response = await route({ ...base, page });
        const data = read(response?.data);
        const pageItems = await map({ ...response, data }, () => {
          stop = true;
        });
        if (Array.isArray(pageItems)) items.push(...pageItems);
        const length = Array.isArray(data) ? data.length : 0;
        if (stop || length === 0 || length < perPage) break;
      }
      return items;
    },
    rest: {
      issues: {
        getComment,
        listComments,
        updateComment,
        listLabelsOnIssue,
      },
      checks: {
        create: createCheckRun,
        update: updateCheckRun,
        listForRef: listCheckRunsForRef,
      },
      pulls: {
        createReview,
        dismissReview,
        listReviews,
      },
    },
  }));
  return {
    getComment,
    listComments,
    updateComment,
    createCheckRun,
    updateCheckRun,
    listCheckRunsForRef,
    listLabelsOnIssue,
    createReview,
    dismissReview,
    listReviews,
    installationOctokit,
  };
});

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  installationOctokit,
}));

import {
  createPullRequestReviewWithComments,
  createReviewCheckRun,
  dismissPullRequestReview,
  findIssueCommentBySentinel,
  findReviewCheckRunByName,
  getIssueCommentIfSentinel,
  listPullRequestLabels,
  resolveVerifiedSummaryCommentRef,
  updateReviewCheckRun,
  upsertReviewSummaryComment,
} from "../src/github/reviewPublish.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";
import { findPublishedThreadBatch } from "../src/github/prSurface.ts";

describe("findIssueCommentBySentinel", () => {
  beforeEach(() => {
    getComment.mockReset();
    listComments.mockReset();
    updateComment.mockReset();
    createCheckRun.mockReset();
    updateCheckRun.mockReset();
    listLabelsOnIssue.mockReset();
    createReview.mockReset();
    listReviews.mockReset();
    installationOctokit.mockClear();
  });

  it("paginates and returns the last bot-authored matching comment across pages", async () => {
    const botUserId = 999;
    const filler = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      user: { id: 42 },
      body: `comment ${i}`,
    }));
    listComments.mockResolvedValueOnce({ data: filler }).mockResolvedValueOnce({
      data: [
        { id: 101, user: { id: botUserId }, body: `${REVIEW_SUMMARY_SENTINEL}\n\nold` },
        { id: 102, user: { id: botUserId }, body: `${REVIEW_SUMMARY_SENTINEL}\n\nnewest` },
        { id: 103, user: { id: 777 }, body: `${REVIEW_SUMMARY_SENTINEL}\n\nspoofed` },
      ],
    });

    const hit = await findIssueCommentBySentinel(
      "tok",
      "o",
      "r",
      42,
      REVIEW_SUMMARY_SENTINEL,
      undefined,
      botUserId,
    );

    expect(listComments).toHaveBeenCalledTimes(2);
    expect(hit).toEqual({
      id: 102,
      url: undefined,
      body: `${REVIEW_SUMMARY_SENTINEL}\n\nnewest`,
      authorId: botUserId,
    });
  });

  it("refuses to match comments without a verified botUserId", async () => {
    listComments.mockResolvedValueOnce({
      data: [{ id: 102, user: { id: 999 }, body: `${REVIEW_SUMMARY_SENTINEL}\n\nnewest` }],
    });

    const hit = await findIssueCommentBySentinel("tok", "o", "r", 1, REVIEW_SUMMARY_SENTINEL);

    expect(hit).toBeNull();
    expect(listComments).not.toHaveBeenCalled();
  });

  it("returns null when no comment matches", async () => {
    listComments.mockResolvedValueOnce({ data: [{ id: 1, user: { id: 999 }, body: "hello" }] });

    const hit = await findIssueCommentBySentinel(
      "tok",
      "o",
      "r",
      1,
      REVIEW_SUMMARY_SENTINEL,
      undefined,
      999,
    );

    expect(hit).toBeNull();
  });

  it("uses a scan-derived existing summary ref without paginating again", async () => {
    const botUserId = 999;
    listComments.mockResolvedValueOnce({
      data: [{ id: 102, user: { id: botUserId }, body: `${REVIEW_SUMMARY_SENTINEL}\n\nnewest` }],
    });

    const found = await findIssueCommentBySentinel(
      "tok",
      "o",
      "r",
      1,
      REVIEW_SUMMARY_SENTINEL,
      undefined,
      botUserId,
    );
    const result = await upsertReviewSummaryComment(
      "tok",
      "o",
      "r",
      1,
      `${REVIEW_SUMMARY_SENTINEL}\n\nupdated`,
      REVIEW_SUMMARY_SENTINEL,
      found,
      undefined,
      botUserId,
    );

    expect(result).toEqual({ id: 102, updated: true });
    expect(listComments).toHaveBeenCalledTimes(1);
    expect(updateComment).toHaveBeenCalledWith(
      expect.objectContaining({
        comment_id: 102,
        body: `${REVIEW_SUMMARY_SENTINEL}\n\nupdated`,
        request: { retries: 0 },
      }),
    );
  });

  it("rejects hint comments authored by another user even when sentinel matches", async () => {
    getComment.mockResolvedValueOnce({
      data: {
        id: 500,
        html_url: "https://github.com/o/r/pull/1#issuecomment-500",
        user: { id: 12345 },
        body: `${REVIEW_SUMMARY_SENTINEL}\n\nspoofed`,
      },
    });
    listComments.mockResolvedValueOnce({
      data: [
        {
          id: 500,
          html_url: "https://github.com/o/r/pull/1#issuecomment-500",
          user: { id: 12345 },
          body: `${REVIEW_SUMMARY_SENTINEL}\n\nspoofed`,
        },
        {
          id: 501,
          html_url: "https://github.com/o/r/pull/1#issuecomment-501",
          user: { id: 999 },
          body: `${REVIEW_SUMMARY_SENTINEL}\n\nauthentic`,
        },
      ],
    });

    await expect(
      getIssueCommentIfSentinel("tok", "o", "r", 500, REVIEW_SUMMARY_SENTINEL, undefined, 999),
    ).resolves.toBeNull();

    getComment.mockResolvedValueOnce({
      data: {
        id: 500,
        html_url: "https://github.com/o/r/pull/1#issuecomment-500",
        user: { id: 12345 },
        body: `${REVIEW_SUMMARY_SENTINEL}\n\nspoofed`,
      },
    });
    const resolved = await resolveVerifiedSummaryCommentRef(
      "tok",
      "o",
      "r",
      1,
      REVIEW_SUMMARY_SENTINEL,
      500,
      undefined,
      999,
    );
    expect(resolved).toEqual({
      id: 501,
      url: "https://github.com/o/r/pull/1#issuecomment-501",
      body: `${REVIEW_SUMMARY_SENTINEL}\n\nauthentic`,
      authorId: 999,
      source: "scan",
    });
  });
});

describe("listPullRequestLabels", () => {
  beforeEach(() => {
    listLabelsOnIssue.mockReset();
    installationOctokit.mockClear();
  });

  it("paginates and returns labels beyond the first page", async () => {
    const pageOne = Array.from({ length: COMMENTS_PAGE_SIZE }, (_, i) => ({
      name: `label-${i + 1}`,
    }));
    const pageTwo = [{ name: "label-beyond-page-one" }, { name: "team-owned" }];
    listLabelsOnIssue.mockResolvedValueOnce({ data: pageOne }).mockResolvedValueOnce({
      data: pageTwo,
    });

    const labels = await listPullRequestLabels("tok", "o", "r", 42, 1_700_000_000_000);

    expect(installationOctokit).toHaveBeenCalledWith("tok", 1_700_000_000_000);
    expect(listLabelsOnIssue).toHaveBeenCalledTimes(2);
    expect(listLabelsOnIssue).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        owner: "o",
        repo: "r",
        issue_number: 42,
        per_page: COMMENTS_PAGE_SIZE,
        page: 1,
      }),
    );
    expect(listLabelsOnIssue).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        per_page: COMMENTS_PAGE_SIZE,
        page: 2,
      }),
    );
    expect(labels).toHaveLength(COMMENTS_PAGE_SIZE + 2);
    expect(labels).toContain("label-beyond-page-one");
    expect(labels).toContain("team-owned");
  });
});

describe("createPullRequestReviewWithComments", () => {
  beforeEach(() => {
    createReview.mockReset();
    installationOctokit.mockClear();
  });

  it("forwards expiresAtTs to installationOctokit", async () => {
    createReview.mockResolvedValueOnce({
      data: { id: 9, html_url: "https://example.com/review/9" },
    });
    const expiresAtTs = 1_700_000_000_000;

    await createPullRequestReviewWithComments(
      "tok",
      "o",
      "r",
      1,
      {
        body: "pointer",
        event: "COMMENT",
        commitId: "sha",
      },
      expiresAtTs,
    );

    expect(installationOctokit).toHaveBeenCalledWith("tok", expiresAtTs);
    expect(createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "o",
        repo: "r",
        pull_number: 1,
        body: "pointer",
        event: "COMMENT",
        commit_id: "sha",
        request: { retries: 0 },
      }),
    );
  });
});

describe("recoverMarkedConversationReply truncation fail-closed", () => {
  it("throws when conversation comments are truncated and marker is not found", async () => {
    const { recoverMarkedConversationReply, recoverMarkedProgressComment } =
      await import("../src/github/prSurfaceMutation.ts");
    const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    const truncatedSurface = {
      ...surface,
      listConversationComments: async () => ({ comments: [], truncated: true }),
    };
    const marker = "<!-- pr-agent:operation-intent 0123456789abcdef01234567 -->";
    await expect(
      recoverMarkedConversationReply(truncatedSurface, marker, "pr-agent[bot]"),
    ).rejects.toMatchObject({ code: "github.recovery_scan_truncated" });
    await expect(
      recoverMarkedProgressComment(truncatedSurface, { operationMarker: marker }),
    ).rejects.toMatchObject({ code: "github.recovery_scan_truncated" });
  });
});

describe("findPublishedThreadBatch", () => {
  it("requires the configured app author when recovering a marked review", async () => {
    const marker = "<!-- pr-agent:operation-intent review-marker -->";
    const { surface, controls } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    const review = (id: number, authorLogin: string) => ({
      id,
      userId: null,
      authorLogin,
      body: marker,
      commitId: "sha-1",
      htmlUrl: `https://github.com/o/r/pull/1#pullrequestreview-${id}`,
      state: "COMMENTED" as const,
    });
    controls.setPullRequestReviews([review(11, "human-reviewer"), review(12, "pr-agent[bot]")]);

    await expect(findPublishedThreadBatch(surface, marker, "sha-1")).resolves.toEqual({
      reviewId: 12,
      reviewUrl: "https://github.com/o/r/pull/1#pullrequestreview-12",
    });
  });
});

describe("dismissPullRequestReview", () => {
  beforeEach(() => {
    dismissReview.mockReset();
    installationOctokit.mockClear();
  });

  it("forwards the review id and message", async () => {
    dismissReview.mockResolvedValueOnce({ data: {} });
    const expiresAtTs = 1_700_000_000_000;
    await dismissPullRequestReview(
      "tok",
      "o",
      "r",
      1,
      { reviewId: 44, message: "Superseded by a later review." },
      expiresAtTs,
    );
    expect(installationOctokit).toHaveBeenCalledWith("tok", expiresAtTs);
    expect(dismissReview).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "o",
        repo: "r",
        pull_number: 1,
        review_id: 44,
        message: "Superseded by a later review.",
      }),
    );
  });
});

describe("review check runs", () => {
  beforeEach(() => {
    createCheckRun.mockReset();
    updateCheckRun.mockReset();
    listCheckRunsForRef.mockReset();
  });

  it("creates an in-progress check run", async () => {
    createCheckRun.mockResolvedValueOnce({
      data: { id: 123, html_url: "https://github.com/o/r/runs/123" },
    });

    await expect(
      createReviewCheckRun("tok", "o", "r", {
        name: "PR Agent Review",
        headSha: "abc123",
        externalId: "wi-1",
        summary: "Running.",
      }),
    ).resolves.toEqual({ id: 123, url: "https://github.com/o/r/runs/123" });

    expect(createCheckRun).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      name: "PR Agent Review",
      head_sha: "abc123",
      status: "in_progress",
      started_at: expect.any(String),
      external_id: "wi-1",
      output: {
        title: "PR Agent Review",
        summary: "Running.",
      },
      request: { retries: 0 },
    });
  });

  it("updates a check run to completed", async () => {
    updateCheckRun.mockResolvedValueOnce({ data: {} });

    await updateReviewCheckRun("tok", "o", "r", 123, {
      name: "PR Agent Review",
      conclusion: "failure",
      completedAt: "2026-07-02T00:00:00.000Z",
      summary: "1 P0/P1 finding",
      detailsUrl: "https://github.com/o/r/pull/1#issuecomment-2",
    });

    expect(updateCheckRun).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      check_run_id: 123,
      name: "PR Agent Review",
      status: "completed",
      conclusion: "failure",
      completed_at: "2026-07-02T00:00:00.000Z",
      details_url: "https://github.com/o/r/pull/1#issuecomment-2",
      output: {
        title: "PR Agent Review",
        summary: "1 P0/P1 finding",
      },
    });
  });

  it("finds an existing check run by exact name, head sha, and external id", async () => {
    listCheckRunsForRef.mockResolvedValueOnce({
      data: {
        check_runs: [
          {
            id: 77,
            name: "PR Agent Review",
            head_sha: "abc123",
            external_id: "other-work-item",
            html_url: null,
          },
          {
            id: 88,
            name: "PR Agent Review",
            head_sha: "abc123",
            external_id: "wi-1",
            html_url: "https://github.com/o/r/runs/88",
          },
        ],
      },
    });

    await expect(
      findReviewCheckRunByName("tok", "o", "r", "abc123", "PR Agent Review", "wi-1"),
    ).resolves.toEqual({ id: 88, url: "https://github.com/o/r/runs/88" });

    expect(listCheckRunsForRef).toHaveBeenCalledWith({
      owner: "o",
      repo: "r",
      ref: "abc123",
      filter: "all",
      check_name: "PR Agent Review",
      per_page: CHECK_RUNS_PAGE_SIZE,
      page: 1,
    });
  });

  it("paginates and ignores same-head runs owned by another work item", async () => {
    const firstPage = Array.from({ length: CHECK_RUNS_PAGE_SIZE }, (_, index) => ({
      id: index + 1,
      name: "PR Agent Review",
      head_sha: "abc123",
      external_id: `other-${index}`,
      html_url: null,
    }));
    listCheckRunsForRef.mockResolvedValueOnce({ data: { check_runs: firstPage } });
    listCheckRunsForRef.mockResolvedValueOnce({
      data: {
        check_runs: [
          {
            id: 202,
            name: "PR Agent Review",
            head_sha: "abc123",
            external_id: "wi-1",
            html_url: "https://github.com/o/r/runs/202",
          },
          {
            id: 203,
            name: "PR Agent Review",
            head_sha: "abc123",
            external_id: "other-work-item",
            html_url: null,
          },
        ],
      },
    });

    await expect(
      findReviewCheckRunByName("tok", "o", "r", "abc123", "PR Agent Review", "wi-1"),
    ).resolves.toEqual({ id: 202, url: "https://github.com/o/r/runs/202" });

    expect(listCheckRunsForRef).toHaveBeenNthCalledWith(2, {
      owner: "o",
      repo: "r",
      ref: "abc123",
      filter: "all",
      check_name: "PR Agent Review",
      per_page: CHECK_RUNS_PAGE_SIZE,
      page: 2,
    });
  });

  it("leaves recovery unresolved when the provider returns multiple exact matches", async () => {
    listCheckRunsForRef.mockResolvedValueOnce({
      data: {
        check_runs: [
          {
            id: 301,
            name: "PR Agent Review",
            head_sha: "abc123",
            external_id: "wi-1",
            html_url: null,
          },
          {
            id: 302,
            name: "PR Agent Review",
            head_sha: "abc123",
            external_id: "wi-1",
            html_url: null,
          },
        ],
      },
    });

    await expect(
      findReviewCheckRunByName("tok", "o", "r", "abc123", "PR Agent Review", "wi-1"),
    ).resolves.toBeNull();
  });

  it("leaves recovery unresolved when the provider omits external id", async () => {
    listCheckRunsForRef.mockResolvedValueOnce({
      data: {
        check_runs: [
          {
            id: 401,
            name: "PR Agent Review",
            head_sha: "abc123",
            html_url: "https://github.com/o/r/runs/401",
          },
        ],
      },
    });

    await expect(
      findReviewCheckRunByName("tok", "o", "r", "abc123", "PR Agent Review", "wi-1"),
    ).resolves.toBeNull();
  });

  it.each([true, false])(
    "rejects incomplete check lookup with an observed match: %s",
    async (matched) => {
      for (let page = 1; page <= CHECK_RUNS_MAX_PAGES; page++) {
        listCheckRunsForRef.mockResolvedValueOnce({
          data: {
            check_runs: Array.from({ length: CHECK_RUNS_PAGE_SIZE }, (_, index) => ({
              id: page * CHECK_RUNS_PAGE_SIZE + index,
              name: "PR Agent Review",
              head_sha: "abc123",
              external_id: matched && page === 2 && index === 0 ? "wi-1" : `other-${page}-${index}`,
              html_url: null,
            })),
          },
        });
      }

      await expect(
        findReviewCheckRunByName("tok", "o", "r", "abc123", "PR Agent Review", "wi-1"),
      ).rejects.toMatchObject({ code: "github.review_check_lookup_incomplete" });
      expect(listCheckRunsForRef).toHaveBeenCalledTimes(CHECK_RUNS_MAX_PAGES);
    },
  );
});
