import { describe, expect, it, vi } from "vitest";
import { AppError } from "../src/errors/appError.ts";
import {
  CollaboratorPermissionCache,
  LivePermissionResolver,
  assertNoWildcardMutationConfig,
  collaboratorPermissionPath,
  createActorAdmissionPolicy,
  normalizeRepoPermission,
  type CollaboratorPermissionFetcher,
  type CollaboratorPermissionRequest,
} from "../src/security/actorAdmission.ts";
import type {
  ActorCapability,
  ActorAdmissionPolicy,
  RepoPermissionLevel,
  TenantScope,
} from "../src/security/contracts.ts";

const SCOPE: TenantScope = {
  installationId: 9,
  repoId: 42,
  owner: "acme",
  repo: "app",
  prNumber: 7,
};

const MUTATING_CAPABILITIES: readonly ActorCapability[] = [
  "fork_admission",
  "review_trigger",
  "describe_trigger",
  "verification_trigger",
  "cancel_work",
  "dismiss_finding",
];

function evaluate(
  policy: ActorAdmissionPolicy,
  permission: RepoPermissionLevel,
  capability: ActorCapability,
  options: {
    readonly actorLogin?: string;
    readonly actorType?: string;
    readonly isForkPr?: boolean;
  } = {},
) {
  return policy.evaluate({
    scope: SCOPE,
    actorLogin: options.actorLogin ?? "alice",
    permission,
    capability,
    ...(options.actorType !== undefined ? { actorType: options.actorType } : {}),
    ...(options.isForkPr !== undefined ? { isForkPr: options.isForkPr } : {}),
  });
}

function permissionRequest(username: string, userId?: number): CollaboratorPermissionRequest {
  return {
    installationId: 9,
    repoId: 42,
    owner: "acme",
    repo: "app",
    username,
    ...(userId !== undefined ? { userId } : {}),
  };
}

describe("actor admission policy", () => {
  const policy = createActorAdmissionPolicy();

  it("denies bot actors by actor type or login suffix", () => {
    expect(evaluate(policy, "admin", "review_trigger", { actorType: "Bot" })).toMatchObject({
      allowed: false,
      code: "bot_actor",
    });
    expect(
      evaluate(policy, "admin", "review_trigger", { actorLogin: "dependabot[bot]" }),
    ).toMatchObject({ allowed: false, code: "bot_actor" });
    expect(evaluate(policy, "admin", "ask_trigger", { actorType: "bot" })).toMatchObject({
      allowed: false,
      code: "bot_actor",
    });
  });

  it("denies unknown or empty actor logins", () => {
    expect(evaluate(policy, "write", "review_trigger", { actorLogin: "" })).toMatchObject({
      allowed: false,
      code: "unknown_actor",
    });
    expect(evaluate(policy, "write", "review_trigger", { actorLogin: "   " })).toMatchObject({
      allowed: false,
      code: "unknown_actor",
    });
  });

  it.each(["write", "maintain", "admin"] as const)(
    "allows %s actors for every capability",
    (permission) => {
      for (const capability of [...MUTATING_CAPABILITIES, "ask_trigger"] as const) {
        expect(evaluate(policy, permission, capability)).toMatchObject({ allowed: true });
        expect(evaluate(policy, permission, capability, { isForkPr: true })).toMatchObject({
          allowed: true,
        });
      }
    },
  );

  it.each(["none", "read"] as const)(
    "denies %s actors for mutating capabilities and untrusted fork asks",
    (permission) => {
      for (const capability of MUTATING_CAPABILITIES) {
        expect(evaluate(policy, permission, capability)).toMatchObject({
          allowed: false,
          code: "insufficient_permission",
        });
      }
      expect(evaluate(policy, permission, "ask_trigger", { isForkPr: false })).toMatchObject({
        allowed: true,
      });
      expect(evaluate(policy, permission, "ask_trigger")).toMatchObject({
        allowed: false,
        code: "untrusted_fork",
      });
      expect(evaluate(policy, permission, "ask_trigger", { isForkPr: true })).toMatchObject({
        allowed: false,
        code: "untrusted_fork",
      });
    },
  );

  it("allows triage only for metered non-fork asks and fails closed when fork status is unknown", () => {
    for (const capability of MUTATING_CAPABILITIES) {
      expect(evaluate(policy, "triage", capability)).toMatchObject({
        allowed: false,
        code: "insufficient_permission",
      });
    }
    expect(evaluate(policy, "triage", "ask_trigger", { isForkPr: false })).toMatchObject({
      allowed: true,
    });
    expect(evaluate(policy, "triage", "ask_trigger")).toMatchObject({
      allowed: false,
      code: "untrusted_fork",
    });
    expect(evaluate(policy, "triage", "ask_trigger", { isForkPr: true })).toMatchObject({
      allowed: false,
      code: "untrusted_fork",
    });
  });

  it("rejects wildcard mutation associations", () => {
    expect(() => assertNoWildcardMutationConfig(new Set(["*"]))).toThrow(AppError);
    expect(() => assertNoWildcardMutationConfig(["OWNER", "*"])).toThrow(AppError);
    expect(() => assertNoWildcardMutationConfig(new Set(["OWNER", "MEMBER"]))).not.toThrow();
  });
});

describe("collaborator permission cache", () => {
  it("coalesces concurrent lookups and caches within the TTL", async () => {
    let current = 1_000;
    let resolveFetch: (value: RepoPermissionLevel) => void = () => undefined;
    const fetcher: CollaboratorPermissionFetcher = vi.fn(
      () =>
        new Promise<RepoPermissionLevel>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const cache = new CollaboratorPermissionCache(fetcher, {
      ttlMs: 60_000,
      now: () => current,
    });
    const first = cache.get(permissionRequest("alice", 7));
    const second = cache.get(permissionRequest("alice", 7));
    expect(fetcher).toHaveBeenCalledTimes(1);
    resolveFetch("write");
    await expect(Promise.all([first, second])).resolves.toEqual(["write", "write"]);
    await expect(cache.get(permissionRequest("alice", 7))).resolves.toBe("write");
    expect(fetcher).toHaveBeenCalledTimes(1);

    current += 60_000;
    const refreshed = cache.get(permissionRequest("alice", 7));
    resolveFetch("admin");
    await expect(refreshed).resolves.toBe("admin");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails closed to none on fetch errors and invalid responses", async () => {
    const failing: CollaboratorPermissionFetcher = vi.fn(async () => {
      throw new Error("rate limited");
    });
    const failingCache = new CollaboratorPermissionCache(failing);
    await expect(failingCache.get(permissionRequest("alice"))).resolves.toBe("none");

    const invalid: CollaboratorPermissionFetcher = vi.fn(async () => ({
      permission: "owner",
      role_name: "superuser",
    }));
    const invalidCache = new CollaboratorPermissionCache(invalid);
    await expect(invalidCache.get(permissionRequest("alice"))).resolves.toBe("none");

    const emptyCache = new CollaboratorPermissionCache(vi.fn(async () => "admin"));
    await expect(emptyCache.get(permissionRequest("   "))).resolves.toBe("none");
  });

  it("uses role_name over permission and normalizes levels", async () => {
    const fetcher: CollaboratorPermissionFetcher = vi.fn(async (request) => {
      if (request.username === "maintainer") return { permission: "write", role_name: "maintain" };
      if (request.username === "triager") return { permission: "read", role_name: "triage" };
      return { permission: "write", role_name: null };
    });
    const cache = new CollaboratorPermissionCache(fetcher);
    await expect(cache.get(permissionRequest("maintainer"))).resolves.toBe("maintain");
    await expect(cache.get(permissionRequest("triager"))).resolves.toBe("triage");
    await expect(cache.get(permissionRequest("writer"))).resolves.toBe("write");
    expect(normalizeRepoPermission("ADMIN")).toBe("admin");
    expect(normalizeRepoPermission("owner")).toBe("none");
    expect(normalizeRepoPermission(42)).toBe("none");
  });

  it("bounds the cache with least-recently-used eviction", async () => {
    const fetcher: CollaboratorPermissionFetcher = vi.fn(async (request) => request.username);
    const cache = new CollaboratorPermissionCache(fetcher, { maxEntries: 2 });
    await cache.get(permissionRequest("alice"));
    await cache.get(permissionRequest("bob"));
    await cache.get(permissionRequest("alice"));
    await cache.get(permissionRequest("carol"));
    expect(cache.size()).toBe(2);
    await cache.get(permissionRequest("alice"));
    expect(fetcher).toHaveBeenCalledTimes(3);
    await cache.get(permissionRequest("bob"));
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("exposes encoded collaborator permission paths", () => {
    expect(collaboratorPermissionPath("acme", "app", "alice")).toBe(
      "/repos/acme/app/collaborators/alice/permission",
    );
    expect(collaboratorPermissionPath("a/b", "c d", "e?f")).toBe(
      "/repos/a%2Fb/c%20d/collaborators/e%3Ff/permission",
    );
  });
});

describe("live permission resolver", () => {
  it("fetches live permission and applies the actor policy", async () => {
    const fetcher: CollaboratorPermissionFetcher = vi.fn(async (request) => {
      if (request.username === "triager") return "triage";
      if (request.username === "outsider") return "read";
      return "write";
    });
    const resolver = new LivePermissionResolver(fetcher);

    await expect(resolver.resolve({ scope: SCOPE, actorLogin: "alice", userId: 7 })).resolves.toBe(
      "write",
    );
    await expect(resolver.resolve({ scope: SCOPE, actorLogin: "alice", userId: 7 })).resolves.toBe(
      "write",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(
      resolver.evaluate({
        scope: SCOPE,
        actorLogin: "alice",
        userId: 7,
        capability: "review_trigger",
      }),
    ).resolves.toMatchObject({ allowed: true, permission: "write" });
    await expect(
      resolver.evaluate({
        scope: SCOPE,
        actorLogin: "triager",
        capability: "review_trigger",
      }),
    ).resolves.toMatchObject({ allowed: false, code: "insufficient_permission" });
    await expect(
      resolver.evaluate({
        scope: SCOPE,
        actorLogin: "outsider",
        capability: "ask_trigger",
        isForkPr: true,
      }),
    ).resolves.toMatchObject({ allowed: false, code: "untrusted_fork" });
  });

  it("fails closed when the collaborator fetch rejects", async () => {
    const fetcher: CollaboratorPermissionFetcher = vi.fn(async () => {
      throw new Error("404 not found");
    });
    const resolver = new LivePermissionResolver(fetcher);
    await expect(
      resolver.evaluate({
        scope: SCOPE,
        actorLogin: "alice",
        capability: "dismiss_finding",
      }),
    ).resolves.toMatchObject({
      allowed: false,
      code: "insufficient_permission",
      permission: "none",
    });
  });
});
