import { createHash } from "node:crypto";
import { createAppAuth, type InstallationAccessTokenAuthentication } from "@octokit/auth-app";
import type { Octokit as CoreOctokit } from "@octokit/core";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import type { EndpointDefaults } from "@octokit/types";
import { AppError, errorMessage } from "../errors/appError.ts";
import { logDebug, logWarn } from "../evlog.ts";
import {
  collaboratorPermissionPath,
  createLivePermissionResolver,
  type CollaboratorPermissionFetcher,
  type LivePermissionResolver,
} from "../security/actorAdmission.ts";
import type { ActorAdmissionPolicy } from "../security/contracts.ts";
import {
  type Config,
  GITHUB_RATE_LIMIT_HEADROOM_WARN_RATIO,
  INSTALLATION_TOKEN_FALLBACK_TTL_MS,
  PRIMARY_RATE_LIMIT_MAX_RETRIES,
  SECONDARY_RATE_LIMIT_MAX_RETRIES,
} from "../settings/index.ts";
import { unrefTimer } from "../util/unrefTimer.ts";
import {
  parseInstallationPermissions,
  type InstallationPermissions,
} from "./installationCapabilities.ts";
import { noteGithubRequestSuccess, noteRateLimitRetryExhausted } from "./rateLimitCircuit.ts";

const ThrottledOctokit = Octokit.plugin(retry, throttling);
export type InstallationOctokit = InstanceType<typeof ThrottledOctokit>;

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type BotIdentity = { userId: number; login: string };

export type InstallationTokenOptions = {
  readonly signal?: AbortSignal;
  readonly repositories?: string[];
  readonly repositoryIds?: number[];
  readonly permissions?: Readonly<Record<string, "read" | "write">>;
};

export type RepositoryInstallation = {
  readonly id: number;
  readonly app_id: number | string;
  readonly suspended_at: string | null;
  readonly permissions: InstallationPermissions;
  readonly repository_selection: "all" | "selected";
};

export type PaginatedOctokitResult<T> = {
  readonly items: T[];
  readonly truncated: boolean;
};

export function stopPaginatedPage<T>(
  state: { page: number; truncated: boolean },
  data: readonly T[],
  perPage: number,
  maxPages: number | undefined,
  done: () => void,
): T[] {
  state.page += 1;
  if (data.length === 0 || data.length < perPage) done();
  else if (maxPages != null && state.page >= maxPages) {
    state.truncated = true;
    done();
  }
  return [...data];
}

export async function paginateOctokitPagesWithMeta<T>(options: {
  perPage: number;
  maxPages?: number;
  fetchPage: (page: number, perPage: number) => Promise<readonly T[]>;
}): Promise<PaginatedOctokitResult<T>> {
  const items: T[] = [];
  for (let page = 1; ; page += 1) {
    const data = await options.fetchPage(page, options.perPage);
    if (data.length === 0) break;
    items.push(...data);
    if (data.length < options.perPage) break;
    if (options.maxPages != null && page >= options.maxPages) return { items, truncated: true };
  }
  return { items, truncated: false };
}

function headerValue(headers: Record<string, unknown>, lowerKey: string): unknown {
  if (lowerKey in headers) return headers[lowerKey];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerKey) return value;
  }
  return undefined;
}

function parseHeaderNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function observeGithubRateLimitHeaders(
  headers: Record<string, unknown> | undefined,
  meta?: { readonly method?: string; readonly url?: string },
): boolean {
  if (!headers) return false;
  const remaining = parseHeaderNumber(headerValue(headers, "x-ratelimit-remaining"));
  const limit = parseHeaderNumber(headerValue(headers, "x-ratelimit-limit"));
  if (remaining == null || limit == null || limit <= 0 || remaining < 0) return false;
  const ratio = remaining / limit;
  if (ratio > GITHUB_RATE_LIMIT_HEADROOM_WARN_RATIO) return false;
  const reset = parseHeaderNumber(headerValue(headers, "x-ratelimit-reset"));
  const rawResource = headerValue(headers, "x-ratelimit-resource");
  const resource =
    typeof rawResource === "string" && rawResource.length > 0 ? rawResource : undefined;
  logWarn("github_rate_limit_headroom_low", {
    remaining,
    limit,
    headroomPct: Math.round(ratio * 100),
    ...(reset != null ? { resetAt: reset } : {}),
    ...(resource != null ? { resource } : {}),
    ...(meta?.method ? { method: meta.method } : {}),
    ...(meta?.url ? { url: meta.url } : {}),
  });
  return true;
}

function createObservedOctokit(auth?: string, recordSuccess = false): InstallationOctokit {
  const octokit = new ThrottledOctokit({
    ...(auth !== undefined ? { auth } : {}),
    throttle: { onRateLimit, onSecondaryRateLimit },
  });
  const hook: unknown = Reflect.get(octokit, "hook");
  if (
    (typeof hook === "object" || typeof hook === "function") &&
    hook != null &&
    "after" in hook &&
    typeof hook.after === "function"
  ) {
    octokit.hook.after("request", (response, options) => {
      if (recordSuccess) noteGithubRequestSuccess();
      observeGithubRateLimitHeaders(response.headers, { method: options.method, url: options.url });
    });
  }
  return octokit;
}

export function onRateLimit(
  retryAfter: number,
  options: Required<EndpointDefaults>,
  _octokit: CoreOctokit,
  retryCount: number,
): boolean {
  const willRetry = retryCount < PRIMARY_RATE_LIMIT_MAX_RETRIES;
  logWarn("octokit_on_rate_limit", {
    method: options.method,
    url: options.url,
    retryAfter,
    retryCount,
    willRetry,
  });
  if (!willRetry) noteRateLimitRetryExhausted("primary");
  return willRetry;
}

export function onSecondaryRateLimit(
  retryAfter: number,
  options: Required<EndpointDefaults>,
  _octokit: CoreOctokit,
  retryCount: number,
): boolean {
  const willRetry = retryAfter > 0 && retryCount < SECONDARY_RATE_LIMIT_MAX_RETRIES;
  logWarn("octokit_on_secondary_rate_limit", {
    method: options.method,
    url: options.url,
    retryAfter,
    retryCount,
    willRetry,
  });
  if (!willRetry) noteRateLimitRetryExhausted("secondary");
  return willRetry;
}

const identityKeyCache = new WeakMap<
  Config["github"],
  { readonly appId: string; readonly privateKey: string; readonly hash: string }
>();

export function githubAppIdentityKey(cfg: Pick<Config, "github">): string {
  const { appId, privateKey } = cfg.github;
  const cached = identityKeyCache.get(cfg.github);
  if (cached && cached.appId === appId && cached.privateKey === privateKey) return cached.hash;
  const hash = createHash("sha256")
    .update(JSON.stringify([appId, privateKey]))
    .digest("hex");
  identityKeyCache.set(cfg.github, { appId, privateKey, hash });
  return hash;
}

export function parseRepositoryInstallation(value: unknown): RepositoryInstallation | undefined {
  if (
    typeof value !== "object" ||
    value == null ||
    Array.isArray(value) ||
    !("id" in value) ||
    !("app_id" in value) ||
    !("suspended_at" in value) ||
    !("permissions" in value) ||
    !("repository_selection" in value)
  ) {
    return undefined;
  }
  if (
    typeof value.id !== "number" ||
    !Number.isSafeInteger(value.id) ||
    value.id <= 0 ||
    (typeof value.app_id !== "number" && typeof value.app_id !== "string") ||
    !Number.isSafeInteger(Number(value.app_id)) ||
    Number(value.app_id) <= 0 ||
    (value.suspended_at !== null &&
      (typeof value.suspended_at !== "string" ||
        !Number.isFinite(Date.parse(value.suspended_at)))) ||
    (value.repository_selection !== "all" && value.repository_selection !== "selected")
  ) {
    return undefined;
  }
  const permissions = parseInstallationPermissions(value.permissions);
  if (!permissions) return undefined;
  return {
    id: value.id,
    app_id: value.app_id,
    suspended_at: value.suspended_at,
    repository_selection: value.repository_selection,
    permissions,
  };
}

export async function mintAppJwtToken(cfg: Pick<Config, "github">): Promise<string> {
  const authFn = createAppAuth({ appId: cfg.github.appId, privateKey: cfg.github.privateKey });
  return (await authFn({ type: "app" })).token;
}

export async function lookupRepositoryInstallation(
  cfg: Pick<Config, "github">,
  owner: string,
  repo: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const jwt = await mintAppJwtToken(cfg);
  signal?.throwIfAborted();
  const { data } = await createObservedOctokit(jwt).rest.apps.getRepoInstallation({
    owner,
    repo,
    request: { signal },
  });
  return data;
}

function targetRepositoryName(repository: unknown): string | undefined {
  if (typeof repository !== "object" || repository == null || Array.isArray(repository)) {
    return undefined;
  }
  const name = Reflect.get(repository, "name");
  if (typeof name === "string" && name.length > 0) return name;
  const fullName = Reflect.get(repository, "full_name");
  if (typeof fullName === "string" && fullName.includes("/")) return fullName.split("/").at(-1);
  return undefined;
}

function repositoryMatchesRequest(
  repository: unknown,
  requestedNames: readonly string[] | undefined,
  requestedIds: readonly number[] | undefined,
): boolean {
  const name = targetRepositoryName(repository);
  if (requestedNames != null) {
    if (name == null) return false;
    if (!requestedNames.some((requested) => requested.toLowerCase() === name.toLowerCase())) {
      return false;
    }
  }
  if (requestedIds != null) {
    const id =
      typeof repository === "object" && repository != null && !Array.isArray(repository)
        ? Reflect.get(repository, "id")
        : undefined;
    if (typeof id !== "number" || !requestedIds.includes(id)) return false;
  }
  return true;
}

function permissionsWithinRequested(
  granted: Readonly<Record<string, string>>,
  requested: Readonly<Record<string, "read" | "write">> | undefined,
): boolean {
  if (requested == null) return true;
  for (const [permission, grant] of Object.entries(granted)) {
    const wanted = requested[permission];
    if (wanted === undefined) {
      if (permission === "metadata" && grant === "read") continue;
      return false;
    }
    if (grant === "admin") return false;
    if (grant !== "read" && grant !== "write") return false;
    if (grant === "write" && wanted !== "write") return false;
  }
  return true;
}

export async function mintScopedInstallationAuth(
  cfg: Pick<Config, "github">,
  installationId: number,
  options: InstallationTokenOptions,
) {
  const jwt = await mintAppJwtToken(cfg);
  options.signal?.throwIfAborted();
  const { data } = await createObservedOctokit(jwt).rest.apps.createInstallationAccessToken({
    installation_id: installationId,
    repositories: options.repositories,
    repository_ids: options.repositoryIds,
    permissions: options.permissions == null ? undefined : { ...options.permissions },
    request: { signal: options.signal },
  });
  const grantedPermissions = parseInstallationPermissions(data.permissions);
  const scopedRequest = options.repositories != null || options.repositoryIds != null;
  const responses = data.repositories;
  const repositoryList = Array.isArray(responses) ? responses : undefined;
  if (
    !grantedPermissions ||
    !permissionsWithinRequested(grantedPermissions, options.permissions) ||
    (data.repository_selection !== "all" && data.repository_selection !== "selected") ||
    (scopedRequest &&
      (data.repository_selection !== "selected" ||
        repositoryList == null ||
        repositoryList.length === 0 ||
        !repositoryList.every((repository) =>
          repositoryMatchesRequest(repository, options.repositories, options.repositoryIds),
        )))
  ) {
    throw new AppError({
      domain: "github",
      kind: "preflight_unavailable",
      message: "GitHub installation token returned invalid permissions or repository scope",
    });
  }
  return data;
}

export async function mintInstallationAuth(
  cfg: Pick<Config, "github">,
  installationId: number,
): Promise<InstallationAccessTokenAuthentication> {
  return createAppAuth({ appId: cfg.github.appId, privateKey: cfg.github.privateKey })({
    type: "installation",
    installationId,
  });
}

type CachedOctokit = {
  readonly octokit: InstallationOctokit;
  expiresAtTs: number;
  evictionTimer: ReturnType<typeof setTimeout> | null;
};

export function createInstallationOctokitCache() {
  const cache = new Map<string, CachedOctokit>();
  const scheduleEviction = (token: string, entry: CachedOctokit) => {
    if (entry.evictionTimer) clearTimeout(entry.evictionTimer);
    const delayMs = Math.max(0, Math.min(entry.expiresAtTs - Date.now(), MAX_TIMER_DELAY_MS));
    entry.evictionTimer = setTimeout(() => {
      const cur = cache.get(token);
      if (cur === entry && cur.expiresAtTs <= Date.now()) cache.delete(token);
    }, delayMs);
    unrefTimer(entry.evictionTimer);
  };

  return function getInstallationOctokit(token: string, expiresAtTs?: number): InstallationOctokit {
    const now = Date.now();
    const cached = cache.get(token);
    if (cached) {
      if (cached.expiresAtTs <= now) {
        if (cached.evictionTimer) clearTimeout(cached.evictionTimer);
        cache.delete(token);
      } else {
        if (expiresAtTs != null && expiresAtTs !== cached.expiresAtTs) {
          cached.expiresAtTs = expiresAtTs;
          scheduleEviction(token, cached);
        }
        return cached.octokit;
      }
    }
    const octokit = createObservedOctokit(token, true);
    const entry: CachedOctokit = {
      octokit,
      expiresAtTs: expiresAtTs ?? now + INSTALLATION_TOKEN_FALLBACK_TTL_MS,
      evictionTimer: null,
    };
    cache.set(token, entry);
    scheduleEviction(token, entry);
    return octokit;
  };
}

export const installationOctokit = createInstallationOctokitCache();

export function createAppBotIdentityLookup() {
  const cache = new Map<string, BotIdentity | Promise<BotIdentity>>();
  return async function resolveBotIdentity(cfg: Pick<Config, "github">): Promise<BotIdentity> {
    const key = githubAppIdentityKey(cfg);
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = (async () => {
      const jwt = await mintAppJwtToken(cfg);
      const { data } = await createObservedOctokit(jwt).rest.apps.getAuthenticated();
      if (!data?.slug) {
        throw new AppError({
          domain: "github",
          kind: "missing_app_slug",
          message: "GitHub App /app response missing slug (cannot resolve bot user)",
        });
      }
      const { data: user } = await createObservedOctokit().rest.users.getByUsername({
        username: `${data.slug}[bot]`,
      });
      return { userId: user.id, login: user.login };
    })();
    cache.set(key, pending);
    try {
      const identity = await pending;
      cache.set(key, identity);
      return identity;
    } catch (error) {
      if (cache.get(key) === pending) cache.delete(key);
      throw error;
    }
  };
}

export const getAppBotIdentity = createAppBotIdentityLookup();

export function prewarmAppBotIdentity(cfg: Pick<Config, "github">) {
  void getAppBotIdentity(cfg).catch((error: unknown) => {
    logDebug("app_bot_identity_prewarm_failed", {
      githubAppId: cfg.github.appId,
      message: errorMessage(error),
    });
  });
}

export function createInstallationPermissionFetcher(
  cfg: Pick<Config, "github">,
): CollaboratorPermissionFetcher {
  return async (request) => {
    const auth = await mintScopedInstallationAuth(cfg, request.installationId, {
      repositories: [request.repo],
      permissions: { metadata: "read" },
    });
    const expiresAtMs = Date.parse(auth.expires_at);
    const octokit = installationOctokit(
      auth.token,
      Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + INSTALLATION_TOKEN_FALLBACK_TTL_MS,
    );
    try {
      const { data } = await octokit.request(
        `GET ${collaboratorPermissionPath(request.owner, request.repo, request.username)}`,
      );
      return data;
    } finally {
      await octokit.request("DELETE /installation/token").catch(() => undefined);
    }
  };
}

export function createInstallationLivePermissionResolver(
  cfg: Pick<Config, "github">,
  policy?: ActorAdmissionPolicy,
): LivePermissionResolver {
  return createLivePermissionResolver(createInstallationPermissionFetcher(cfg), policy);
}
