import type { Pool, PoolClient } from "pg";
import { AppError } from "../errors/appError.ts";
import type { LeaseFenceToken, TenantScope } from "../security/contracts.ts";
import { isTx, queryOne, withTransaction } from "./postgres.ts";

export type { LeaseFenceToken, TenantScope };

export type CachedBotIdentity = {
  readonly userId: number;
  readonly login: string;
};

function isPgPool(client: Pool | PoolClient): client is Pool {
  return (
    "connect" in client &&
    typeof client.connect === "function" &&
    !("release" in client && typeof client.release === "function")
  );
}

function isRealPoolClient(client: Pool | PoolClient): client is PoolClient {
  return "release" in client && typeof client.release === "function";
}

function leaseLostError(fence: LeaseFenceToken): AppError {
  return new AppError({
    domain: "agent_work",
    kind: "pr_actor_lease_lost",
    message: "PR actor lease is no longer held by this execution",
    context: { workItemId: fence.workItemId, leaseEpoch: fence.leaseEpoch },
  });
}

export async function lockLeaseForShare(
  client: Pool | PoolClient,
  fence: LeaseFenceToken,
): Promise<void> {
  const row = await queryOne<{ ok: number }>(
    client,
    `SELECT 1 AS ok
       FROM pr_actor_leases
      WHERE work_item_id = $1
        AND lease_epoch = $2
        AND expires_at > now()
      FOR SHARE`,
    [fence.workItemId, fence.leaseEpoch],
  );
  if (row == null) {
    throw leaseLostError(fence);
  }
}

export async function withLeaseFence<T>(
  client: Pool | PoolClient,
  fence: LeaseFenceToken,
  fn: (tx: Pool | PoolClient) => Promise<T>,
): Promise<T> {
  if (isPgPool(client)) {
    return withTransaction(client, async (tx) => {
      await lockLeaseForShare(tx, fence);
      return fn(tx);
    });
  }
  if (isRealPoolClient(client) && !isTx(client)) {
    throw new AppError({
      domain: "db",
      kind: "transaction_required",
      message: "withLeaseFence requires a Pool or an active Tx opened by withTransaction",
      context: { workItemId: fence.workItemId, leaseEpoch: fence.leaseEpoch },
    });
  }
  await lockLeaseForShare(client, fence);
  return fn(client);
}

export async function withEpochLeaseFence<T>(
  client: Pool | PoolClient,
  workItemId: string,
  leaseEpoch: number | null | undefined,
  fn: (tx: Pool | PoolClient) => Promise<T>,
): Promise<T> {
  if (leaseEpoch == null) {
    return fn(client);
  }
  return withLeaseFence(client, { workItemId, leaseEpoch }, fn);
}

export async function populateBotIdentityCacheWithRetry(params: {
  readonly readIdentity: () => Promise<CachedBotIdentity>;
  readonly writeIdentity: (identity: CachedBotIdentity) => Promise<void>;
  readonly signal: AbortSignal;
  readonly onFailure?: (error: unknown, attempt: number) => void;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly refreshIntervalMs?: number;
}): Promise<boolean> {
  const baseDelayMs = params.baseDelayMs ?? 1_000;
  const maxDelayMs = params.maxDelayMs ?? 60_000;
  const refreshIntervalMs = params.refreshIntervalMs;
  let populated = false;
  for (let attempt = 1; ; attempt += 1) {
    if (params.signal.aborted) return populated;
    try {
      const identity = await params.readIdentity();
      params.signal.throwIfAborted();
      await params.writeIdentity(identity);
      populated = true;
      if (refreshIntervalMs == null || refreshIntervalMs <= 0) {
        return true;
      }
      attempt = 0;
      if (!(await waitForRetry(refreshIntervalMs, params.signal))) return true;
      continue;
    } catch (error: unknown) {
      if (params.signal.reason !== undefined && error === params.signal.reason) return populated;
      params.onFailure?.(error, attempt);
    }
    const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt - 1, 30));
    if (!(await waitForRetry(delayMs, params.signal))) return populated;
  }
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function readCachedBotIdentity(
  client: Pool | PoolClient,
  appId: string,
): Promise<CachedBotIdentity | null> {
  const trimmedAppId = appId.trim();
  if (trimmedAppId.length === 0) return null;
  const row = await queryOne<{ bot_user_id: string | number; bot_login: string }>(
    client,
    `SELECT bot_user_id, bot_login
       FROM bot_identity_cache
      WHERE app_id = $1
      LIMIT 1`,
    [trimmedAppId],
  );
  if (row == null) return null;
  const userId = Number(row.bot_user_id);
  const login = row.bot_login.trim();
  if (!Number.isSafeInteger(userId) || userId <= 0 || login.length === 0) {
    return null;
  }
  return { userId, login };
}

export async function writeCachedBotIdentity(
  client: Pool | PoolClient,
  appId: string,
  identity: CachedBotIdentity,
): Promise<void> {
  const trimmedAppId = appId.trim();
  const trimmedLogin = identity.login.trim();
  if (
    trimmedAppId.length === 0 ||
    !Number.isSafeInteger(identity.userId) ||
    identity.userId <= 0 ||
    trimmedLogin.length === 0
  ) {
    throw new AppError({
      domain: "db",
      kind: "invalid_bot_identity",
      message: "bot_identity_cache requires non-empty app_id, positive bot_user_id, and login",
      context: { appIdPresent: trimmedAppId.length > 0, botUserId: identity.userId },
    });
  }
  await client.query(
    `INSERT INTO bot_identity_cache (app_id, bot_user_id, bot_login, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (app_id)
     DO UPDATE SET bot_user_id = EXCLUDED.bot_user_id,
                   bot_login = EXCLUDED.bot_login,
                   updated_at = now()`,
    [trimmedAppId, identity.userId, trimmedLogin],
  );
}
