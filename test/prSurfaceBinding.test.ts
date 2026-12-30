import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestConfig } from "./helpers/config.ts";

const mocks = vi.hoisted(() => ({
  pullsGet: vi.fn(),
  updatePull: vi.fn(),
  getReviewComment: vi.fn(),
  getReview: vi.fn(),
  updateReviewComment: vi.fn(),
  dismissReview: vi.fn(),
  createReview: vi.fn(),
  getComment: vi.fn(),
  updateComment: vi.fn(),
  checksGet: vi.fn(),
  checksCreate: vi.fn(),
  checksUpdate: vi.fn(),
  createCommitStatus: vi.fn(),
  listPullRequestsAssociatedWithCommit: vi.fn(),
  graphql: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({
    node: {
      id: "PRRT_thread",
      pullRequest: {
        number: 7,
        repository: { name: "r", owner: { login: "o" }, nameWithOwner: "o/r" },
      },
    },
  })),
  botIdentity: vi.fn(async () => ({ userId: 999, login: "pr-agent[bot]" })),
}));

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  installationOctokit: () => ({
    graphql: mocks.graphql,
    rest: {
      pulls: {
        get: mocks.pullsGet,
        update: mocks.updatePull,
        getReviewComment: mocks.getReviewComment,
        getReview: mocks.getReview,
        updateReviewComment: mocks.updateReviewComment,
        dismissReview: mocks.dismissReview,
        createReview: mocks.createReview,
      },
      issues: { getComment: mocks.getComment, updateComment: mocks.updateComment },
      checks: { get: mocks.checksGet, create: mocks.checksCreate, update: mocks.checksUpdate },
      repos: {
        createCommitStatus: mocks.createCommitStatus,
        listPullRequestsAssociatedWithCommit: mocks.listPullRequestsAssociatedWithCommit,
      },
    },
    paginate: async (
      fn: (opts: unknown) => Promise<{ data?: unknown }>,
      opts: unknown,
      map?: (response: { data: unknown }, done: () => void) => unknown,
    ) => {
      const result = await fn(opts);
      if (map) return map({ ...result, data: result?.data }, () => undefined);
      return result?.data;
    },
  }),
  getAppBotIdentity: mocks.botIdentity,
}));

import { parseCiSummaryMarker, renderCiSummaryCell } from "../src/review/ci.ts";
import { createPrSurface } from "../src/github/prSurface.ts";
import { unfencedSurface } from "../src/agentWork/writeFence.ts";
import {
  createReviewCapabilityPolicy,
  installationCapabilitiesFromPermissions,
} from "../src/github/installationCapabilities.ts";
import type { EgressGateway } from "../src/security/contracts.ts";
import type { GitHubTokenBroker } from "../src/github/tokenBrokerContracts.ts";

function policy(permissions: Record<string, string>) {
  return createReviewCapabilityPolicy(
    installationCapabilitiesFromPermissions({
      scope: { appId: "1", installationId: 42, owner: "o", repo: "r" },
      generation: "1",
      permissions,
    }),
  );
}

function surface(extra: Partial<Parameters<typeof createPrSurface>[0]> = {}) {
  return createPrSurface({
    mutationBoundary: unfencedSurface(),
    cfg: makeTestConfig(),
    installationId: 42,
    repoId: 9001,
    owner: "o",
    repo: "r",
    prNumber: 7,
    installation: { token: "tok", expiresAtTs: Date.now() + 3_600_000, ttlMs: 3_600_000 },
    capabilities: policy({
      contents: "write",
      pull_requests: "write",
      issues: "write",
      checks: "write",
      statuses: "write",
    }),
    ...extra,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pullsGet.mockResolvedValue({ data: { head: { sha: "head-7" } } });
  mocks.listPullRequestsAssociatedWithCommit.mockResolvedValue({ data: [] });
  mocks.graphql.mockResolvedValue({
    node: {
      id: "PRRT_thread",
      pullRequest: {
        number: 7,
        repository: { name: "r", owner: { login: "o" }, nameWithOwner: "o/r" },
      },
    },
  });
  mocks.botIdentity.mockResolvedValue({ userId: 999, login: "pr-agent[bot]" });
});

describe("PrSurface capability policy and head binding", () => {
  it("fails closed for mutations when the capability policy denies them", async () => {
    const denied = surface({
      capabilities: policy({ contents: "read", pull_requests: "read" }),
    });
    await expect(denied.updatePullRequest({ title: "T", body: "B" })).rejects.toMatchObject({
      code: "github.essential_access_denied",
    });
    await expect(denied.resolveInlineReviewThread("PRRT_thread")).rejects.toMatchObject({
      code: "github.review_thread_resolution_denied",
    });
    await expect(denied.unresolveInlineReviewThread("PRRT_thread")).rejects.toMatchObject({
      code: "github.review_thread_resolution_denied",
    });
  });

  it("requires a capability policy for mutations", async () => {
    const policyFree = surface({ capabilities: undefined });
    await expect(policyFree.updatePullRequest({ title: "T", body: "B" })).rejects.toMatchObject({
      code: "github.essential_access_denied",
    });
  });

  it("rejects commit statuses and check runs whose head SHA drifts from the PR head", async () => {
    const prSurface = surface();
    await expect(
      prSurface.setReviewCommitStatus("other-head", { state: "success", description: "ok" }),
    ).rejects.toMatchObject({ code: "github.head_sha_mismatch" });
    await expect(prSurface.startReviewCheck("other-head", "ext-1")).rejects.toMatchObject({
      code: "github.head_sha_mismatch",
    });
    mocks.checksGet.mockResolvedValue({ data: { id: 88, head_sha: "other-head" } });
    await expect(
      prSurface.finishReviewCheck({ checkRunId: 88, conclusion: "success", summary: "done" }),
    ).rejects.toMatchObject({ code: "github.head_sha_mismatch" });
    expect(mocks.createCommitStatus).not.toHaveBeenCalled();
    expect(mocks.checksCreate).not.toHaveBeenCalled();
    expect(mocks.checksUpdate).not.toHaveBeenCalled();
  });

  it("binds terminal check and status updates to a previous head of the bound PR", async () => {
    mocks.pullsGet.mockResolvedValue({ data: { head: { sha: "head-8" } } });
    mocks.listPullRequestsAssociatedWithCommit.mockResolvedValue({
      data: [{ number: 7, base: { repo: { owner: { login: "o" }, name: "r" } } }],
    });
    mocks.checksGet.mockResolvedValue({ data: { id: 88, head_sha: "head-7" } });
    mocks.createCommitStatus.mockResolvedValue({ data: {} });
    mocks.checksUpdate.mockResolvedValue({ data: {} });
    const prSurface = surface();
    await expect(
      prSurface.setReviewCommitStatus("head-7", { state: "success", description: "ok" }),
    ).resolves.toBeUndefined();
    await expect(
      prSurface.finishReviewCheck({ checkRunId: 88, conclusion: "success", summary: "done" }),
    ).resolves.toBeUndefined();
    expect(mocks.createCommitStatus).toHaveBeenCalledWith(
      expect.objectContaining({ sha: "head-7", state: "success" }),
    );
    expect(mocks.checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ check_run_id: 88, conclusion: "success" }),
    );
    await expect(prSurface.startReviewCheck("head-7", "ext-1")).rejects.toMatchObject({
      code: "github.head_sha_mismatch",
    });
  });
});

describe("PrSurface ownership binding", () => {
  it("rejects thread resolution for a thread on a different pull request or repository", async () => {
    mocks.graphql.mockResolvedValueOnce({
      node: {
        id: "PRRT_thread",
        pullRequest: {
          number: 8,
          repository: { name: "r", owner: { login: "o" }, nameWithOwner: "o/r" },
        },
      },
    });
    await expect(surface().resolveInlineReviewThread("PRRT_thread")).rejects.toThrow(
      /pull request/i,
    );

    mocks.graphql.mockResolvedValueOnce({
      node: {
        id: "PRRT_thread",
        pullRequest: {
          number: 7,
          repository: { name: "other", owner: { login: "o" }, nameWithOwner: "o/other" },
        },
      },
    });
    await expect(surface().resolveInlineReviewThread("PRRT_thread")).rejects.toThrow(/repository/i);
  });

  it("rejects comments owned by another pull request or user", async () => {
    mocks.getComment.mockResolvedValueOnce({
      data: {
        id: 11,
        issue_url: "https://api.github.com/repos/o/r/issues/8",
        user: { id: 999 },
      },
    });
    await expect(surface().editComment(11, "hello")).rejects.toThrow(/bound pull request/i);
    expect(mocks.updateComment).not.toHaveBeenCalled();

    mocks.getComment.mockResolvedValueOnce({
      data: {
        id: 12,
        issue_url: "https://api.github.com/repos/o/r/issues/7",
        user: { id: 1234 },
      },
    });
    await expect(surface().editComment(12, "hello")).rejects.toThrow(/App bot/i);

    mocks.getReviewComment.mockResolvedValueOnce({
      data: {
        id: 13,
        pull_request_url: "https://api.github.com/repos/o/r/pulls/8",
        user: { id: 999 },
      },
    });
    await expect(surface().editReviewComment(13, "hello")).rejects.toThrow(/bound pull request/i);
    expect(mocks.updateReviewComment).not.toHaveBeenCalled();

    mocks.getReviewComment.mockRejectedValueOnce(
      Object.assign(new Error("Not Found"), { status: 404 }),
    );
    await expect(surface().editReviewComment(14, "hello")).resolves.toBe(false);
    expect(mocks.updateReviewComment).not.toHaveBeenCalled();
  });

  it("rejects dismissing a review that does not belong to the bound pull request", async () => {
    mocks.getReview.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
    await expect(
      surface().dismissPullRequestReview({ reviewId: 9, message: "stale" }),
    ).rejects.toThrow(/Review does not exist/i);
    expect(mocks.dismissReview).not.toHaveBeenCalled();
  });
});

describe("PrSurface egress and thread token broker", () => {
  it("sanitizes outbound markdown and titles", async () => {
    const egress: EgressGateway = {
      sanitizeText: vi.fn((_surface, text) => `[redacted] ${text}`),
      sanitizeRecord: vi.fn((_surface, record) => record),
    };
    mocks.getComment.mockResolvedValue({
      data: {
        id: 15,
        issue_url: "https://api.github.com/repos/o/r/issues/7",
        user: { id: 999 },
      },
    });
    mocks.updateComment.mockResolvedValue({ data: {} });
    mocks.updatePull.mockResolvedValue({ data: {} });
    const prSurface = surface({ egress });
    await prSurface.editComment(15, "secret body");
    expect(mocks.updateComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: "[redacted] secret body" }),
    );
    await prSurface.updatePullRequest({ title: "secret title", body: "secret body" });
    expect(mocks.updatePull).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "[redacted] secret title",
        body: "[redacted] secret body",
      }),
    );
    expect(egress.sanitizeText).toHaveBeenCalledWith("github_markdown", "secret body");
    expect(egress.sanitizeText).toHaveBeenCalledWith("postgres_artifact", "secret title");
    expect(egress.sanitizeText).toHaveBeenCalledWith("postgres_artifact", "secret body");
  });

  it("preserves server markers and trusted summary HTML while sanitizing untrusted content", async () => {
    mocks.getComment.mockResolvedValueOnce({
      data: {
        id: 15,
        issue_url: "https://api.github.com/repos/o/r/issues/7",
        user: { id: 999 },
      },
    });
    mocks.updateComment.mockResolvedValue({ data: {} });
    const ciCell = renderCiSummaryCell(
      {
        status: "failing",
        headline: "CI failed",
        failures: [
          {
            name: "build",
            reason: "bad",
            fixHint: "fix",
            url: "https://github.com/o/r/actions/runs/1",
          },
        ],
      },
      "head-7",
      1,
    );
    const body = [
      "<table>",
      "<tbody>",
      `<tr><td><strong>CI</strong></td><td>${ciCell}</td></tr>`,
      "</tbody>",
      "</table>",
      "",
      "@user Fixes #123 <script>alert(1)</script> ![img](https://evil.test/x.png)",
      "<!-- pr-agent:review-meta headSha=head-7 lens=review stale=false -->",
    ].join("\n");
    await surface().editComment(15, body);
    const sent = mocks.updateComment.mock.calls[0]?.[0]?.body as string;
    expect(sent).toContain("<table>");
    expect(sent).toContain(
      '<strong><a href="https://github.com/o/r/actions/runs/1">build</a></strong>',
    );
    expect(parseCiSummaryMarker(sent)).toMatchObject({ head: "head-7", version: 1 });
    expect(sent).toContain("<!-- pr-agent:review-meta headSha=head-7 lens=review stale=false -->");
    expect(sent).not.toContain("<script>");
    expect(sent).not.toContain("![img]");
    expect(sent).toContain("`@user`");
    expect(sent).toContain("`Fixes #123`");
  });

  it("preserves description markers and user-authored PR content on updatePullRequest", async () => {
    mocks.updatePull.mockResolvedValue({ data: {} });
    const user =
      "Screenshot: ![img](https://evil.test/x.png)\n\n<table><tr><td>raw</td></tr></table>\n\n[@user](https://example.test) Fixes #123";
    const agent = [
      "<!-- PR_AGENT_DESCRIPTION_BEGIN -->",
      "## PR Agent Description",
      "",
      '1. <a href="https://github.com/o/r/pull/7/files#diff-x"><code>src/x.ts</code></a>: change',
      "<!-- PR_AGENT_DESCRIPTION_END -->",
    ].join("\n");
    await surface().updatePullRequest({
      title: "<b>My Title</b>",
      body: `${user}\n\n${agent}`,
    });
    const sent = mocks.updatePull.mock.calls[0]?.[0];
    expect(sent?.title).toBe("<b>My Title</b>");
    expect(sent?.body).toContain(user);
    expect(sent?.body).toContain("<!-- PR_AGENT_DESCRIPTION_BEGIN -->");
    expect(sent?.body).toContain("<!-- PR_AGENT_DESCRIPTION_END -->");
    expect(sent?.body).toContain(
      '<a href="https://github.com/o/r/pull/7/files#diff-x"><code>src/x.ts</code></a>',
    );
  });

  it("mints and revokes a resolve_thread token only when resolution is enabled", async () => {
    const mint = vi.fn(async () => ({
      token: "scoped-resolve",
      role: "resolve_thread" as const,
      installationId: 42,
      repositoryIds: [9001],
      expiresAt: "2026-12-30T23:00:00.000Z",
      permissions: { contents: "write" as const, pull_requests: "write" as const },
    }));
    const revoke = vi.fn(async () => undefined);
    const broker: GitHubTokenBroker = { mint, revoke };
    mocks.graphql.mockImplementation(async (...args: unknown[]): Promise<unknown> => {
      const query = typeof args[0] === "string" ? args[0] : "";
      if (query.includes("resolveReviewThread")) {
        return {
          resolveReviewThread: { thread: { id: "PRRT_thread", isResolved: true } },
        };
      }
      return {
        node: {
          id: "PRRT_thread",
          pullRequest: {
            number: 7,
            repository: { name: "r", owner: { login: "o" }, nameWithOwner: "o/r" },
          },
        },
      };
    });

    await surface({ tokenBroker: broker }).resolveInlineReviewThread("PRRT_thread");
    expect(mint).toHaveBeenCalledWith({
      scope: { installationId: 42, repoId: 9001, owner: "o", repo: "r", prNumber: 7 },
      role: "resolve_thread",
    });
    expect(revoke).toHaveBeenCalledTimes(1);
  });
});
