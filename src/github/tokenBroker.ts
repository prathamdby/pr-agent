import { AppError } from "../errors/appError.ts";
import type { Config } from "../settings/index.ts";
import type { TenantScope } from "../security/contracts.ts";
import { unrefTimer } from "../util/unrefTimer.ts";
import { mintAppJwtToken } from "./appAuth.ts";
import type {
  GitHubTokenBroker,
  ScopedInstallationToken,
  TokenRole,
} from "./tokenBrokerContracts.ts";

const GITHUB_API_URL = "https://api.github.com";
const DEFAULT_MINT_TIMEOUT_MS = 10_000;
const DEFAULT_REVOKE_TIMEOUT_MS = 5_000;

export const TOKEN_ROLE_PERMISSIONS: Readonly<
  Record<TokenRole, Readonly<Record<string, "read" | "write">>>
> = {
  clone_ro: { contents: "read", metadata: "read" },
  read_api: {
    pull_requests: "read",
    issues: "read",
    checks: "read",
    statuses: "read",
    actions: "read",
    metadata: "read",
  },
  publish_review: {
    pull_requests: "write",
    issues: "write",
    checks: "write",
    statuses: "write",
    metadata: "read",
  },
  resolve_thread: { contents: "write", pull_requests: "write", metadata: "read" },
};

export const tokenRolePermissions = TOKEN_ROLE_PERMISSIONS;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type GitHubTokenBrokerOptions = {
  readonly cfg: Pick<Config, "github">;
  readonly apiUrl?: string;
  readonly fetch?: FetchLike;
  readonly jwt?: () => Promise<string>;
  readonly now?: () => number;
  readonly mintTimeoutMs?: number;
  readonly revokeTimeoutMs?: number;
};

type BrokerConfigInput =
  | GitHubTokenBrokerOptions
  | (Pick<Config, "github"> & { readonly apiUrl?: string; readonly fetch?: FetchLike });

function normalizeOptions(input: BrokerConfigInput): GitHubTokenBrokerOptions {
  if ("cfg" in input) return input;
  const cfg = input as Pick<Config, "github">;
  return {
    cfg,
    ...(input.apiUrl !== undefined ? { apiUrl: input.apiUrl } : {}),
    ...(input.fetch !== undefined ? { fetch: input.fetch } : {}),
  };
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}

function scopedTokenError(message: string, cause?: unknown): AppError {
  return new AppError({
    domain: "github",
    kind: "preflight_unavailable",
    message,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function timeoutError(message: string): Error {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function responseHeaders(authorization: string, accept: string) {
  return {
    Accept: accept,
    Authorization: authorization,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "pr-agent",
  };
}

async function runWithTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = timeoutError("GitHub token broker request timed out");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    unrefTimer(timer);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function parseGrantedPermissions(
  value: unknown,
  requested: Readonly<Record<string, "read" | "write">>,
): Readonly<Record<string, "read" | "write">> {
  if (!isRecordLike(value)) {
    throw scopedTokenError("GitHub installation token response omitted permissions");
  }
  const granted: Record<string, "read" | "write"> = {};
  for (const [permission, grant] of Object.entries(value)) {
    const wanted = requested[permission];
    if (wanted === undefined) {
      if (permission === "metadata" && grant === "read") {
        granted[permission] = grant;
        continue;
      }
      throw scopedTokenError(
        `GitHub installation token granted unrequested permission ${permission}`,
      );
    }
    if (grant !== "read" && grant !== "write") {
      throw scopedTokenError(`GitHub installation token granted invalid permission ${permission}`);
    }
    if (grant === "write" && wanted !== "write") {
      throw scopedTokenError(
        `GitHub installation token widened permission ${permission} beyond ${wanted}`,
      );
    }
    granted[permission] = grant;
  }
  return granted;
}

function parseScopedRepository(
  scope: TenantScope,
  data: Record<string, unknown>,
): { readonly id: number; readonly name: string } {
  if (data.repository_selection !== "selected") {
    throw scopedTokenError("GitHub installation token was not scoped to selected repositories");
  }
  const repositories = data.repositories;
  if (!Array.isArray(repositories) || repositories.length !== 1) {
    throw scopedTokenError("GitHub installation token response returned invalid repositories");
  }
  const repository = repositories[0];
  if (!isRecordLike(repository)) {
    throw scopedTokenError("GitHub installation token response returned malformed repository");
  }
  const rawName = repository.name;
  const rawFullName = repository.full_name;
  const name = typeof rawName === "string" ? rawName : undefined;
  const fullName = typeof rawFullName === "string" ? rawFullName : undefined;
  if (name != null && name.toLowerCase() !== scope.repo.toLowerCase()) {
    throw scopedTokenError("GitHub installation token returned a different repository");
  }
  if (fullName != null && fullName.toLowerCase() !== `${scope.owner}/${scope.repo}`.toLowerCase()) {
    throw scopedTokenError("GitHub installation token returned a different repository");
  }
  if (name == null && fullName == null) {
    throw scopedTokenError("GitHub installation token returned a different repository");
  }
  const id = repository.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    if (scope.repoId > 0) return { id: scope.repoId, name: name ?? scope.repo };
    throw scopedTokenError("GitHub installation token response omitted repository id");
  }
  if (scope.repoId > 0 && id !== scope.repoId) {
    throw scopedTokenError("GitHub installation token returned a different repository id");
  }
  return { id, name: name ?? scope.repo };
}

export class GitHubTokenBrokerImpl implements GitHubTokenBroker {
  readonly #options: GitHubTokenBrokerOptions;

  constructor(options: BrokerConfigInput) {
    this.#options = normalizeOptions(options);
  }

  async mint(params: {
    readonly scope: TenantScope;
    readonly role: TokenRole;
  }): Promise<ScopedInstallationToken> {
    const requested = TOKEN_ROLE_PERMISSIONS[params.role];
    const apiUrl = (this.#options.apiUrl ?? GITHUB_API_URL).replace(/\/$/, "");
    const jwt = await (this.#options.jwt ?? (() => mintAppJwtToken(this.#options.cfg)))();
    const fetchImpl = this.#options.fetch ?? globalThis.fetch;
    const timeoutMs = this.#options.mintTimeoutMs ?? DEFAULT_MINT_TIMEOUT_MS;
    const body = JSON.stringify({
      repositories: [params.scope.repo],
      permissions: requested,
    });
    const url = `${apiUrl}/app/installations/${params.scope.installationId}/access_tokens`;
    const raw = await runWithTimeout(timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          ...responseHeaders(`Bearer ${jwt}`, "application/vnd.github+json"),
          "Content-Type": "application/json",
        },
        body,
        signal,
      });
      if (!response.ok) {
        throw scopedTokenError(
          `GitHub installation token mint failed with status ${response.status}`,
        );
      }
      try {
        return (await response.json()) as unknown;
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw error;
        throw scopedTokenError("GitHub installation token response was not valid JSON", error);
      }
    });
    if (!isRecordLike(raw)) {
      throw scopedTokenError("GitHub installation token response was not an object");
    }
    if (typeof raw.token !== "string" || raw.token.length === 0) {
      throw scopedTokenError("GitHub installation token response omitted token");
    }
    try {
      if (typeof raw.expires_at !== "string" || !Number.isFinite(Date.parse(raw.expires_at))) {
        throw scopedTokenError("GitHub installation token response omitted expires_at");
      }
      const repository = parseScopedRepository(params.scope, raw);
      const permissions = parseGrantedPermissions(raw.permissions, requested);
      return {
        token: raw.token,
        role: params.role,
        installationId: params.scope.installationId,
        repositoryIds: [repository.id],
        expiresAt: raw.expires_at,
        permissions,
      };
    } catch (error) {
      await this.#revokeToken(raw.token).catch(() => undefined);
      throw error;
    }
  }

  async #revokeToken(token: string): Promise<void> {
    const apiUrl = (this.#options.apiUrl ?? GITHUB_API_URL).replace(/\/$/, "");
    const fetchImpl = this.#options.fetch ?? globalThis.fetch;
    const timeoutMs = this.#options.revokeTimeoutMs ?? DEFAULT_REVOKE_TIMEOUT_MS;
    const url = `${apiUrl}/installation/token`;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(timeoutError("GitHub installation token revocation timed out"));
      }, timeoutMs);
      unrefTimer(timer);
      try {
        const response = await fetchImpl(url, {
          method: "DELETE",
          headers: responseHeaders(`Bearer ${token}`, "application/vnd.github+json"),
          signal: controller.signal,
        });
        if (response.status === 204 || response.status === 200) return;
        if (response.status >= 500 && attempt === 0) {
          lastError = scopedTokenError(
            `GitHub installation token revocation failed with status ${response.status}`,
          );
          continue;
        }
        throw scopedTokenError(
          `GitHub installation token revocation failed with status ${response.status}`,
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (isAbortError(error) || controller.signal.aborted) {
          throw scopedTokenError("GitHub installation token revocation timed out", error);
        }
        lastError = error;
        if (attempt === 0) continue;
        throw scopedTokenError("GitHub installation token revocation failed", error);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError instanceof Error
      ? scopedTokenError("GitHub installation token revocation failed", lastError)
      : scopedTokenError("GitHub installation token revocation failed");
  }

  async revoke(token: ScopedInstallationToken): Promise<void> {
    await this.#revokeToken(token.token);
  }

  withScopedToken<T>(
    params: { readonly scope: TenantScope; readonly role: TokenRole },
    fn: (token: ScopedInstallationToken) => Promise<T>,
  ): Promise<T> {
    return withScopedToken(this, params, fn);
  }
}

export function createGitHubTokenBroker(options: BrokerConfigInput): GitHubTokenBrokerImpl {
  return new GitHubTokenBrokerImpl(options);
}

export type ScopedTokenRequest = {
  readonly scope: TenantScope;
  readonly role: TokenRole;
};

export function withScopedToken<T>(
  broker: GitHubTokenBroker,
  params: ScopedTokenRequest,
  fn: (token: ScopedInstallationToken) => Promise<T>,
): Promise<T>;
export function withScopedToken<T>(
  params: ScopedTokenRequest & { readonly broker: GitHubTokenBroker },
  fn: (token: ScopedInstallationToken) => Promise<T>,
): Promise<T>;
export async function withScopedToken<T>(
  brokerOrParams: GitHubTokenBroker | (ScopedTokenRequest & { readonly broker: GitHubTokenBroker }),
  paramsOrFn: ScopedTokenRequest | ((token: ScopedInstallationToken) => Promise<T>),
  maybeFn?: (token: ScopedInstallationToken) => Promise<T>,
): Promise<T> {
  const broker = "broker" in brokerOrParams ? brokerOrParams.broker : brokerOrParams;
  const params =
    maybeFn === undefined
      ? (brokerOrParams as ScopedTokenRequest & { readonly broker?: GitHubTokenBroker })
      : (paramsOrFn as ScopedTokenRequest);
  const fn = maybeFn ?? (paramsOrFn as (token: ScopedInstallationToken) => Promise<T>);
  const token = await broker.mint({ scope: params.scope, role: params.role });
  try {
    return await fn(token);
  } finally {
    await broker.revoke?.(token);
  }
}
