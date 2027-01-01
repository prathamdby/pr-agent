import { AppError } from "../errors/appError.ts";
import type {
  ActorAdmissionDecision,
  ActorAdmissionPolicy,
  ActorCapability,
  RepoPermissionLevel,
  TenantScope,
} from "./contracts.ts";

export type ActorAdmissionInput = Parameters<ActorAdmissionPolicy["evaluate"]>[0];
export type ActorAdmissionDenialCode = Extract<
  ActorAdmissionDecision,
  { readonly allowed: false }
>["code"];

const MUTATING_CAPABILITIES: ReadonlySet<ActorCapability> = new Set<ActorCapability>([
  "fork_admission",
  "review_trigger",
  "describe_trigger",
  "verification_trigger",
  "cancel_work",
  "dismiss_finding",
]);

const ASK_TRUSTED_PERMISSIONS: ReadonlySet<RepoPermissionLevel> = new Set<RepoPermissionLevel>([
  "write",
  "maintain",
  "admin",
]);

function normalizedLogin(actorLogin: string): string {
  return actorLogin.trim();
}

function isBotActor(login: string, actorType?: string): boolean {
  const type = actorType?.trim().toLowerCase();
  return type === "bot" || login.toLowerCase().endsWith("[bot]");
}

function denied(
  input: ActorAdmissionInput,
  actorLogin: string,
  code: ActorAdmissionDenialCode,
  reason: string,
): ActorAdmissionDecision {
  return {
    allowed: false,
    actorLogin,
    permission: input.permission,
    capability: input.capability,
    reason,
    code,
  };
}

export function evaluateActorAdmission(input: ActorAdmissionInput): ActorAdmissionDecision {
  const actorLogin = normalizedLogin(input.actorLogin);
  if (isBotActor(actorLogin, input.actorType)) {
    return denied(input, actorLogin, "bot_actor", "Bot actors cannot trigger intake actions");
  }
  if (actorLogin.length === 0) {
    return denied(input, actorLogin, "unknown_actor", "Actor login is required for admission");
  }
  if (input.capability === "ask_trigger") {
    if (input.isForkPr !== false && !ASK_TRUSTED_PERMISSIONS.has(input.permission)) {
      return denied(
        input,
        actorLogin,
        "untrusted_fork",
        "Untrusted fork actors cannot trigger metered ask actions",
      );
    }
    return {
      allowed: true,
      actorLogin,
      permission: input.permission,
      capability: input.capability,
      reason: `Permission ${input.permission} can trigger metered ask actions`,
    };
  }
  if (
    MUTATING_CAPABILITIES.has(input.capability) &&
    ASK_TRUSTED_PERMISSIONS.has(input.permission)
  ) {
    return {
      allowed: true,
      actorLogin,
      permission: input.permission,
      capability: input.capability,
      reason: `Permission ${input.permission} can trigger ${input.capability}`,
    };
  }
  return denied(
    input,
    actorLogin,
    "insufficient_permission",
    `Permission ${input.permission} cannot trigger ${input.capability}`,
  );
}

export class StaticActorAdmissionPolicy implements ActorAdmissionPolicy {
  evaluate(input: ActorAdmissionInput): ActorAdmissionDecision {
    return evaluateActorAdmission(input);
  }
}

export function createActorAdmissionPolicy(): ActorAdmissionPolicy {
  return new StaticActorAdmissionPolicy();
}

export const defaultActorAdmissionPolicy: ActorAdmissionPolicy = createActorAdmissionPolicy();

export type CollaboratorPermissionResponse = {
  readonly permission?: unknown;
  readonly role_name?: unknown;
};

export type CollaboratorPermissionValue =
  | CollaboratorPermissionResponse
  | string
  | null
  | undefined;

export type CollaboratorPermissionRequest = {
  readonly installationId: number;
  readonly repoId: number;
  readonly owner: string;
  readonly repo: string;
  readonly username: string;
  readonly userId?: number | string;
};

export type CollaboratorPermissionFetcher = (
  request: CollaboratorPermissionRequest,
) => Promise<CollaboratorPermissionValue>;

export type CollaboratorPermissionCacheOptions = {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
};

const DEFAULT_COLLABORATOR_PERMISSION_TTL_MS = 60_000;
const DEFAULT_COLLABORATOR_PERMISSION_MAX_ENTRIES = 1_000;
const REPO_PERMISSION_LEVELS: ReadonlySet<string> = new Set([
  "admin",
  "maintain",
  "write",
  "triage",
  "read",
  "none",
]);

export function normalizeRepoPermission(value: unknown): RepoPermissionLevel {
  if (typeof value !== "string") return "none";
  const normalized = value.trim().toLowerCase();
  if (REPO_PERMISSION_LEVELS.has(normalized)) return normalized as RepoPermissionLevel;
  return "none";
}

function permissionFromResponse(value: CollaboratorPermissionValue): RepoPermissionLevel {
  if (typeof value === "string") return normalizeRepoPermission(value);
  if (value == null || typeof value !== "object") return "none";
  const roleName = normalizeRepoPermission(value.role_name);
  if (roleName !== "none") return roleName;
  return normalizeRepoPermission(value.permission);
}

export type WebhookActorPermissionSource = {
  readonly permission?: RepoPermissionLevel;
  readonly resolver?: LivePermissionResolver;
  readonly scope?: TenantScope;
};

export function resolveActorPermissionSync(
  source: WebhookActorPermissionSource | undefined,
  request: CollaboratorPermissionRequest | undefined,
): RepoPermissionLevel | undefined {
  if (source?.permission !== undefined) return source.permission;
  if (source?.resolver === undefined) return undefined;
  if (source.scope !== undefined) {
    return source.resolver.peekPermission({
      scope: source.scope,
      actorLogin: request?.username ?? "",
      ...(request?.userId !== undefined ? { userId: request.userId } : {}),
    });
  }
  return request === undefined ? undefined : source.resolver.peekPermission(request);
}

function cacheKey(request: CollaboratorPermissionRequest): string {
  const actor = request.userId ?? request.username.trim().toLowerCase();
  return `${request.installationId}:${request.repoId}:${String(actor)}`;
}

type CacheEntry = {
  readonly permission: RepoPermissionLevel;
  readonly expiresAt: number;
};

export type CollaboratorPermissionCacheInit = CollaboratorPermissionCacheOptions & {
  readonly fetcher: CollaboratorPermissionFetcher;
};

export class CollaboratorPermissionCache {
  private readonly fetcher: CollaboratorPermissionFetcher;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<RepoPermissionLevel>>();

  constructor(
    fetcherOrInit: CollaboratorPermissionFetcher | CollaboratorPermissionCacheInit,
    options: CollaboratorPermissionCacheOptions = {},
  ) {
    const init = typeof fetcherOrInit === "function" ? options : fetcherOrInit;
    this.fetcher = typeof fetcherOrInit === "function" ? fetcherOrInit : fetcherOrInit.fetcher;
    this.ttlMs = Math.max(0, init.ttlMs ?? DEFAULT_COLLABORATOR_PERMISSION_TTL_MS);
    this.maxEntries = Math.max(1, init.maxEntries ?? DEFAULT_COLLABORATOR_PERMISSION_MAX_ENTRIES);
    this.now = init.now ?? Date.now;
  }

  getPermission(request: CollaboratorPermissionRequest): Promise<RepoPermissionLevel> {
    return this.get(request);
  }
  peekPermission(request: CollaboratorPermissionRequest): RepoPermissionLevel | undefined {
    const username = request.username.trim();
    if (username.length === 0) return undefined;
    const normalizedRequest = { ...request, username };
    const key = cacheKey(normalizedRequest);
    const cached = this.entries.get(key);
    if (cached === undefined) return undefined;
    if (cached.expiresAt > this.now()) return cached.permission;
    this.entries.delete(key);
    return undefined;
  }

  async get(request: CollaboratorPermissionRequest): Promise<RepoPermissionLevel> {
    const username = request.username.trim();
    if (username.length === 0) return "none";
    const normalizedRequest = { ...request, username };
    const key = cacheKey(normalizedRequest);
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > this.now()) {
        this.entries.delete(key);
        this.entries.set(key, cached);
        return cached.permission;
      }
      this.entries.delete(key);
    }
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;
    const promise = this.fetchAndStore(key, normalizedRequest);
    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async fetchAndStore(
    key: string,
    request: CollaboratorPermissionRequest,
  ): Promise<RepoPermissionLevel> {
    let permission: RepoPermissionLevel;
    try {
      permission = permissionFromResponse(await this.fetcher(request));
    } catch {
      permission = "none";
    }
    this.entries.delete(key);
    this.entries.set(key, { permission, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
    return permission;
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}

export type PermissionLookupInput =
  | CollaboratorPermissionRequest
  | {
      readonly scope: TenantScope;
      readonly actorLogin: string;
      readonly userId?: number | string;
    };

export type LiveActorAdmissionInput = {
  readonly scope: TenantScope;
  readonly actorLogin: string;
  readonly actorType?: string;
  readonly capability: ActorCapability;
  readonly isForkPr?: boolean;
  readonly userId?: number | string;
};

function toPermissionRequest(input: PermissionLookupInput): CollaboratorPermissionRequest {
  if ("scope" in input) {
    return {
      installationId: input.scope.installationId,
      repoId: input.scope.repoId,
      owner: input.scope.owner,
      repo: input.scope.repo,
      username: input.actorLogin,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
    };
  }
  return input;
}

export function collaboratorPermissionPath(owner: string, repo: string, username: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(username)}/permission`;
}

export type LivePermissionResolverInit = {
  readonly fetcher?: CollaboratorPermissionFetcher;
  readonly cache?: CollaboratorPermissionCache;
  readonly cacheOptions?: CollaboratorPermissionCacheOptions;
  readonly policy?: ActorAdmissionPolicy;
};

export class LivePermissionResolver {
  private readonly cache: CollaboratorPermissionCache;
  private readonly policy: ActorAdmissionPolicy;

  constructor(
    source:
      | CollaboratorPermissionFetcher
      | CollaboratorPermissionCache
      | LivePermissionResolverInit,
    policy: ActorAdmissionPolicy = defaultActorAdmissionPolicy,
  ) {
    if (source instanceof CollaboratorPermissionCache) {
      this.cache = source;
      this.policy = policy;
      return;
    }
    if (typeof source === "function") {
      this.cache = new CollaboratorPermissionCache(source);
      this.policy = policy;
      return;
    }
    if (source.cache !== undefined) {
      this.cache = source.cache;
    } else if (source.fetcher !== undefined) {
      this.cache = new CollaboratorPermissionCache(source.fetcher, source.cacheOptions);
    } else {
      throw new AppError({
        domain: "config",
        kind: "invalid_enum",
        message: "LivePermissionResolver requires a permission fetcher or cache",
      });
    }
    this.policy = source.policy ?? policy;
  }

  resolvePermission(input: PermissionLookupInput): Promise<RepoPermissionLevel> {
    return this.resolve(input);
  }
  peekPermission(input: PermissionLookupInput): RepoPermissionLevel | undefined {
    return this.cache.peekPermission(toPermissionRequest(input));
  }

  async resolve(input: PermissionLookupInput): Promise<RepoPermissionLevel> {
    return this.cache.get(toPermissionRequest(input));
  }

  async evaluate(input: LiveActorAdmissionInput): Promise<ActorAdmissionDecision> {
    const permission = await this.resolve(input);
    return this.policy.evaluate({
      scope: input.scope,
      actorLogin: input.actorLogin,
      permission,
      capability: input.capability,
      ...(input.actorType !== undefined ? { actorType: input.actorType } : {}),
      ...(input.isForkPr !== undefined ? { isForkPr: input.isForkPr } : {}),
    });
  }
}

export function createCollaboratorPermissionCache(
  fetcher: CollaboratorPermissionFetcher,
  options: CollaboratorPermissionCacheOptions = {},
): CollaboratorPermissionCache {
  return new CollaboratorPermissionCache(fetcher, options);
}

export function createLivePermissionResolver(
  source: CollaboratorPermissionFetcher | CollaboratorPermissionCache | LivePermissionResolverInit,
  policy: ActorAdmissionPolicy = defaultActorAdmissionPolicy,
): LivePermissionResolver {
  return new LivePermissionResolver(source, policy);
}

export function assertNoWildcardMutationConfig(
  allowedAssociations: ReadonlySet<string> | readonly string[],
): void {
  for (const association of allowedAssociations) {
    if (association.trim() === "*") {
      throw new AppError({
        domain: "config",
        kind: "invalid_enum",
        message: "Wildcard associations cannot authorize mutating or approval capabilities",
        context: { allowedAssociations: [...allowedAssociations] },
      });
    }
  }
}
