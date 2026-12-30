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
      repos: { createCommitStatus: mocks.createCommitStatus },
    },
  }),
  getAppBotIdentity: mocks.botIdentity,
}));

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
      code: "github.essential_access_denied",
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
    expect(egress.sanitizeText).toHaveBeenCalledWith("github_title", "secret title");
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
