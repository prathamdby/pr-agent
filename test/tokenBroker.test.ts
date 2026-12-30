import { describe, expect, it, vi } from "vitest";
import {
  createGitHubTokenBroker,
  TOKEN_ROLE_PERMISSIONS,
  withScopedToken,
  type FetchLike,
} from "../src/github/tokenBroker.ts";
import type { TenantScope } from "../src/security/contracts.ts";

const scope: TenantScope = {
  installationId: 42,
  repoId: 9001,
  owner: "o",
  repo: "r",
  prNumber: 7,
};

function makeBroker(fetchImpl: FetchLike, extra: { apiUrl?: string } = {}) {
  return createGitHubTokenBroker({
    cfg: { github: { appId: "1", privateKey: "test-key" } },
    jwt: async () => "app-jwt",
    fetch: fetchImpl,
    apiUrl: extra.apiUrl,
  });
}

function mintResponse(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      token: "ghs_scoped",
      expires_at: "2026-12-30T23:00:00.000Z",
      repository_selection: "selected",
      repositories: [{ id: 9001, name: "r", full_name: "o/r" }],
      permissions: TOKEN_ROLE_PERMISSIONS.clone_ro,
      ...overrides,
    }),
    { status: 201, headers: { "content-type": "application/json" } },
  );
}

describe("GitHubTokenBroker mint", () => {
  it("requests an explicitly scoped repository and minimal role permissions", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => mintResponse());
    const broker = makeBroker(fetchMock);

    const token = await broker.mint({ scope, role: "clone_ro" });

    expect(token).toEqual({
      token: "ghs_scoped",
      role: "clone_ro",
      installationId: 42,
      repositoryIds: [9001],
      expiresAt: "2026-12-30T23:00:00.000Z",
      permissions: { contents: "read", metadata: "read" },
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.github.com/app/installations/42/access_tokens");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(
      JSON.stringify({
        repositories: ["r"],
        permissions: { contents: "read", metadata: "read" },
      }),
    );
    expect(init?.headers).toMatchObject({ Authorization: "Bearer app-jwt" });
  });

  it("keeps roles disjoint", () => {
    expect(TOKEN_ROLE_PERMISSIONS.publish_review).not.toHaveProperty("contents");
    expect(TOKEN_ROLE_PERMISSIONS.resolve_thread).toEqual({
      contents: "write",
      pull_requests: "write",
      metadata: "read",
    });
    expect(TOKEN_ROLE_PERMISSIONS.read_api).toEqual({
      pull_requests: "read",
      issues: "read",
      checks: "read",
      statuses: "read",
      actions: "read",
      metadata: "read",
    });
  });

  it.each([
    ["repository_selection", { repository_selection: "all" }],
    ["missing repositories", { repositories: undefined }],
    [
      "multiple repositories",
      {
        repositories: [
          { id: 1, name: "r" },
          { id: 2, name: "x" },
        ],
      },
    ],
    ["wrong repository", { repositories: [{ id: 9001, name: "other" }] }],
    ["wrong repository id", { repositories: [{ id: 2, name: "r" }] }],
    ["widened permission", { permissions: { contents: "write" } }],
    ["extra permission", { permissions: { contents: "read", issues: "write" } }],
    ["admin permission", { permissions: { contents: "admin" } }],
    ["metadata write", { permissions: { contents: "read", metadata: "write" } }],
    ["unrequested admin", { permissions: { contents: "read", pull_requests: "admin" } }],
    ["missing permissions", { permissions: undefined }],
  ])("fail-closes on %s", async (_label, overrides) => {
    const broker = makeBroker(async () => mintResponse(overrides));
    await expect(broker.mint({ scope, role: "clone_ro" })).rejects.toThrow();
  });

  it("accepts the implicit metadata read grant and rejects unrequested writes", async () => {
    const accepted = makeBroker(async () =>
      mintResponse({ permissions: { contents: "read", metadata: "read" } }),
    );
    await expect(accepted.mint({ scope, role: "clone_ro" })).resolves.toMatchObject({
      permissions: { contents: "read", metadata: "read" },
    });
    const widened = makeBroker(async () =>
      mintResponse({ permissions: { contents: "read", metadata: "read", issues: "write" } }),
    );
    await expect(widened.mint({ scope, role: "clone_ro" })).rejects.toThrow(/unrequested/i);
  });

  it("revokes a minted token when response validation fails", async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(mintResponse({ permissions: { contents: "write" } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const broker = makeBroker(fetchMock);
    await expect(broker.mint({ scope, role: "clone_ro" })).rejects.toThrow(/widened/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "DELETE",
      headers: expect.objectContaining({ Authorization: "Bearer ghs_scoped" }),
    });
  });

  it("throws on non-2xx mint responses", async () => {
    const broker = makeBroker(async () => new Response("nope", { status: 422 }));
    await expect(broker.mint({ scope, role: "read_api" })).rejects.toThrow(/mint failed/i);
  });

  it("times out when the response body stalls past the mint deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<FetchLike>(async (_input, init) => {
        const body = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              controller.error(init.signal?.reason ?? new Error("aborted"));
            });
          },
        });
        return new Response(body, {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      });
      const broker = createGitHubTokenBroker({
        cfg: { github: { appId: "1", privateKey: "test-key" } },
        jwt: async () => "app-jwt",
        fetch: fetchMock,
        mintTimeoutMs: 1_000,
      });
      const pending = broker.mint({ scope, role: "clone_ro" }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      const timedOut = await pending;
      expect(timedOut).toMatchObject({
        name: "TimeoutError",
        message: expect.stringMatching(/timed out/i),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("GitHubTokenBroker revocation", () => {
  const token = {
    token: "ghs_scoped",
    role: "resolve_thread" as const,
    installationId: 42,
    repositoryIds: [9001],
    expiresAt: "2026-12-30T23:00:00.000Z",
    permissions: { contents: "write" as const, pull_requests: "write" as const },
  };

  it("deletes the installation token with bearer auth", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => new Response(null, { status: 204 }));
    const broker = makeBroker(fetchMock);
    await broker.revoke(token);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/installation/token",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ Authorization: "Bearer ghs_scoped" }),
      }),
    );
  });

  it("retries exactly once on 5xx and network failures", async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await makeBroker(fetchMock).revoke(token);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const networkFetch = vi
      .fn<FetchLike>()
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await makeBroker(networkFetch).revoke(token);
    expect(networkFetch).toHaveBeenCalledTimes(2);
  });

  it("fails verification after exhausting retries and on non-204 responses", async () => {
    const failing = vi.fn<FetchLike>(async () => new Response(null, { status: 500 }));
    await expect(makeBroker(failing).revoke(token)).rejects.toThrow(/revocation failed/i);
    expect(failing).toHaveBeenCalledTimes(2);

    const rejected = vi.fn<FetchLike>(async () => new Response(null, { status: 401 }));
    await expect(makeBroker(rejected).revoke(token)).rejects.toThrow(/revocation failed/i);
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it("revokes the scoped token in finally when the operation fails", async () => {
    const revoke = vi.fn(async () => undefined);
    const mint = vi.fn(async () => token);
    const broker = { mint, revoke };
    await expect(
      withScopedToken(broker, { scope, role: "resolve_thread" }, async () => {
        throw new Error("graphql failed");
      }),
    ).rejects.toThrow("graphql failed");
    expect(mint).toHaveBeenCalledWith({ scope, role: "resolve_thread" });
    expect(revoke).toHaveBeenCalledWith(token);

    const successMint = vi.fn(async () => token);
    const successRevoke = vi.fn(async () => undefined);
    await expect(
      withScopedToken(
        { broker: { mint: successMint, revoke: successRevoke }, scope, role: "resolve_thread" },
        async () => "ok",
      ),
    ).resolves.toBe("ok");
    expect(successRevoke).toHaveBeenCalledWith(token);
  });
});
