import { createHash } from "node:crypto";
import { createAppAuth, type InstallationAccessTokenAuthentication } from "@octokit/auth-app";
import type { Octokit as CoreOctokit } from "@octokit/core";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import type { EndpointDefaults } from "@octokit/types";
import { AppError, errorMessage } from "../errors/appError.ts";
import { logDebug } from "../evlog.ts";
import {
  type Config,
  INSTALLATION_TOKEN_FALLBACK_TTL_MS,
  PRIMARY_RATE_LIMIT_MAX_RETRIES,
  SECONDARY_RATE_LIMIT_MAX_RETRIES,
  TOKEN_FRESHNESS_BUFFER_MS,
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

export type InstallationToken = {
  readonly token: string;
  readonly expiresAtTs: number;
  readonly ttlMs: number;
  readonly permissions?: InstallationPermissions;
  readonly repositories?: readonly string[];
  readonly repositorySelection?: "all" | "selected";
};

export type InstallationTokenOptions = {
  readonly signal?: AbortSignal;
  readonly repositories?: string[];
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

export function onRateLimit(
  retryAfter: number,
  options: Required<EndpointDefaults>,
  _octokit: CoreOctokit,
  retryCount: number,
): boolean {
  const willRetry = retryCount < PRIMARY_RATE_LIMIT_MAX_RETRIES;
  logDebug("octokit_on_rate_limit", {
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
  logDebug("octokit_on_secondary_rate_limit", {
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

async function mintAppJwtToken(cfg: Pick<Config, "github">): Promise<string> {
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
  const { data } = await new Octokit({ auth: jwt }).rest.apps.getRepoInstallation({
    owner,
    repo,
    request: { signal },
  });
  return data;
}

export async function mintScopedInstallationAuth(
  cfg: Pick<Config, "github">,
  installationId: number,
  options: InstallationTokenOptions,
) {
  const jwt = await mintAppJwtToken(cfg);
  options.signal?.throwIfAborted();
  const { data } = await new Octokit({ auth: jwt }).rest.apps.createInstallationAccessToken({
    installation_id: installationId,
    repositories: options.repositories,
    request: { signal: options.signal },
  });
  if (
    !parseInstallationPermissions(data.permissions) ||
    (data.repository_selection !== "all" && data.repository_selection !== "selected") ||
    (options.repositories &&
      (data.repository_selection !== "selected" ||
        data.repositories?.some((repository) => !options.repositories?.includes(repository.name))))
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

export async function mintInstallationToken(
  cfg: Pick<Config, "github">,
  installationId: number,
  options?: InstallationTokenOptions,
): Promise<InstallationToken> {
  const now = Date.now();
  if (options) {
    const auth = await mintScopedInstallationAuth(cfg, installationId, options);
    const parsed = Date.parse(auth.expires_at);
    const expiresAtTs = Number.isFinite(parsed) ? parsed : now + INSTALLATION_TOKEN_FALLBACK_TTL_MS;
    return {
      token: auth.token,
      expiresAtTs,
      ttlMs: Math.max(0, expiresAtTs - now),
      permissions: auth.permissions,
      repositories: auth.repositories?.map((repository) => repository.name) ?? options.repositories,
      repositorySelection: auth.repository_selection,
    };
  }
  const auth = await mintInstallationAuth(cfg, installationId);
  const parsed = auth.expiresAt ? Date.parse(auth.expiresAt) : Number.NaN;
  const expiresAtTs = Number.isFinite(parsed) ? parsed : now + INSTALLATION_TOKEN_FALLBACK_TTL_MS;
  return {
    token: auth.token,
    expiresAtTs,
    ttlMs: Math.max(0, expiresAtTs - now),
    permissions: auth.permissions,
  };
}

export function isInstallationTokenNearExpiry(
  expiresAtTs: number,
  now: number = Date.now(),
): boolean {
  return now >= expiresAtTs - TOKEN_FRESHNESS_BUFFER_MS;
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
    const octokit = new ThrottledOctokit({
      auth: token,
      throttle: { onRateLimit, onSecondaryRateLimit },
    });
    octokit.hook.after("request", () => {
      noteGithubRequestSuccess();
    });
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
      const { data } = await new ThrottledOctokit({
        auth: jwt,
        throttle: { onRateLimit, onSecondaryRateLimit },
      }).rest.apps.getAuthenticated();
      if (!data?.slug) {
        throw new AppError({
          domain: "github",
          kind: "missing_app_slug",
          message: "GitHub App /app response missing slug (cannot resolve bot user)",
        });
      }
      const { data: user } = await new ThrottledOctokit({
        throttle: { onRateLimit, onSecondaryRateLimit },
      }).rest.users.getByUsername({ username: `${data.slug}[bot]` });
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
