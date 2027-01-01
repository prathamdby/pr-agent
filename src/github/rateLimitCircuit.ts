import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolClient } from "pg";
import type { AgentRunnerToolExecutor } from "../agent/providers.ts";
import { captureEvent } from "../analytics/index.ts";
import { queryOne } from "../db/postgres.ts";
import { errorMessage } from "../errors/appError.ts";
import { logWarn, tryUseLogger } from "../evlog.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import { SHARED_RATE_LIMIT_CIRCUIT_COOLDOWN_MS } from "../settings/index.ts";

export const RATE_LIMIT_CIRCUIT_THRESHOLD = 3;
export type RateLimitFailureClass = "primary" | "secondary";

export type RateLimitCircuit = {
  readonly installationId: number;
  readonly recordSuccess: () => void;
  readonly recordFailure: (kind: RateLimitFailureClass) => boolean;
  readonly isOpen: () => boolean;
  readonly consecutiveFailures: () => number;
  readonly hydrateOpenFromShared: (kind?: RateLimitFailureClass, openUntil?: Date) => void;
  readonly lastErrorKind?: () => RateLimitFailureClass | undefined;
  readonly openUntilMs?: () => number | null;
};

const CORRELATION_KEYS = [
  "installationId",
  "owner",
  "repo",
  "prNumber",
  "workItemId",
  "executionId",
] as const;

function circuitCorrelationContext(
  circuit: RateLimitCircuit | undefined,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const loggerCtx = tryUseLogger()?.getContext();
  const out: Record<string, unknown> = {};
  if (loggerCtx) {
    for (const key of CORRELATION_KEYS) {
      if (loggerCtx[key] !== undefined) out[key] = loggerCtx[key];
    }
  }
  if (circuit !== undefined) out.installationId = circuit.installationId;
  if (extra) Object.assign(out, extra);
  return out;
}

export type SharedRateLimitCircuitRow = {
  readonly installationId: number;
  readonly openUntil: Date;
  readonly lastErrorKind: string;
};

const circuitStore = new AsyncLocalStorage<RateLimitCircuit>();

export const CIRCUIT_OPEN_TOOL_RESULT =
  "Rate-limit circuit open: further nonessential GitHub tools are blocked for this run. Prefer publish/submit tools with evidence already gathered.";

export const ESSENTIAL_GITHUB_TOOL_NAMES: ReadonlySet<string> = new Set([
  "publish_thread",
  "publish_summary",
  "submit_specialist_brief",
  "submitVerification",
  "submitDescription",
]);

export const GITHUB_API_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...ESSENTIAL_GITHUB_TOOL_NAMES,
  "searchCode",
]);

export function createRateLimitCircuit(params: {
  readonly installationId: number;
  readonly threshold?: number;
  readonly onOpened?: (kind: RateLimitFailureClass) => void;
  readonly now?: () => number;
}): RateLimitCircuit {
  const threshold = params.threshold ?? RATE_LIMIT_CIRCUIT_THRESHOLD;
  const now = params.now ?? Date.now;
  let consecutive = 0;
  let open = false;
  let openUntilMs: number | null = null;
  let lastErrorKind: RateLimitFailureClass | undefined;

  const isCurrentlyOpen = () => {
    if (!open || openUntilMs == null) return open;
    if (now() < openUntilMs) return true;
    open = false;
    openUntilMs = null;
    consecutive = 0;
    lastErrorKind = undefined;
    return false;
  };

  return {
    installationId: params.installationId,
    consecutiveFailures: () => consecutive,
    isOpen: isCurrentlyOpen,
    lastErrorKind: () => lastErrorKind,
    openUntilMs: () => openUntilMs,
    recordSuccess() {
      consecutive = 0;
      if (open && openUntilMs != null && now() >= openUntilMs) {
        open = false;
        openUntilMs = null;
        lastErrorKind = undefined;
      }
    },
    recordFailure(kind) {
      if (isCurrentlyOpen()) return false;
      lastErrorKind = kind;
      consecutive += 1;
      if (consecutive < threshold) return false;
      open = true;
      openUntilMs = null;
      params.onOpened?.(kind);
      return true;
    },
    hydrateOpenFromShared(kind, openUntil) {
      const untilMs = openUntil?.getTime() ?? now() + SHARED_RATE_LIMIT_CIRCUIT_COOLDOWN_MS;
      if (now() >= untilMs) return;
      if (open && openUntilMs == null) return;
      open = true;
      openUntilMs = openUntilMs == null ? untilMs : Math.max(openUntilMs, untilMs);
      consecutive = threshold;
      if (kind != null) lastErrorKind = kind;
    },
  };
}

export const runWithRateLimitCircuit = <T>(circuit: RateLimitCircuit, fn: () => T): T =>
  circuitStore.run(circuit, fn);

export const getActiveRateLimitCircuit = (): RateLimitCircuit | undefined =>
  circuitStore.getStore();

export function noteRateLimitRetryExhausted(kind: RateLimitFailureClass) {
  const circuit = circuitStore.getStore();
  if (!circuit?.recordFailure(kind)) return;
  const openUntilMs = circuit.openUntilMs?.() ?? null;
  const context = circuitCorrelationContext(circuit, {
    kind,
    lastErrorKind: kind,
    threshold: RATE_LIMIT_CIRCUIT_THRESHOLD,
    ...(openUntilMs != null ? { openUntilMs } : {}),
  });
  logWarn("github_rate_limit_circuit_opened", context);
  try {
    captureEvent({
      distinctId: `installation:${circuit.installationId}`,
      event: "github rate limit circuit opened",
      properties: context,
    });
  } catch (error) {
    logWarn("github_rate_limit_circuit_analytics_failed", {
      installationId: circuit.installationId,
      kind,
      message: sanitizeLogMessage(errorMessage(error)),
    });
  }
}

export function noteGithubRequestSuccess() {
  circuitStore.getStore()?.recordSuccess();
}

export function shouldShortCircuitGithubTool(toolName: string): boolean {
  const circuit = circuitStore.getStore();
  return (
    Boolean(circuit?.isOpen()) &&
    GITHUB_API_TOOL_NAMES.has(toolName) &&
    !ESSENTIAL_GITHUB_TOOL_NAMES.has(toolName)
  );
}

export function wrapExecutorsWithRateLimitCircuit(
  executors: Record<string, AgentRunnerToolExecutor>,
): Record<string, AgentRunnerToolExecutor> {
  const wrapped: Record<string, AgentRunnerToolExecutor> = {};
  for (const [name, executor] of Object.entries(executors)) {
    wrapped[name] = async (args, ctx?) => {
      if (shouldShortCircuitGithubTool(name)) {
        const circuit = circuitStore.getStore();
        const errorKind = circuit?.lastErrorKind?.();
        const openUntilMs = circuit?.openUntilMs?.() ?? null;
        logWarn(
          "github_tool_circuit_short_circuit",
          circuitCorrelationContext(circuit, {
            tool: name,
            ...(errorKind != null ? { lastErrorKind: errorKind, errorKind } : {}),
            ...(openUntilMs != null ? { openUntilMs } : {}),
          }),
        );
        return { error: true, message: CIRCUIT_OPEN_TOOL_RESULT };
      }
      return executor(args, ctx);
    };
  }
  return wrapped;
}

export async function upsertSharedRateLimitCircuit(
  client: Pool | PoolClient,
  params: {
    readonly installationId: number;
    readonly openUntil: Date;
    readonly lastErrorKind: string;
  },
) {
  await client.query(
    `INSERT INTO github_installation_rate_limit_circuits (installation_id, open_until, last_error_kind)
     VALUES ($1, $2, $3)
     ON CONFLICT (installation_id) DO UPDATE SET
       open_until = GREATEST(github_installation_rate_limit_circuits.open_until, EXCLUDED.open_until),
       last_error_kind = CASE
         WHEN EXCLUDED.open_until >= github_installation_rate_limit_circuits.open_until
         THEN EXCLUDED.last_error_kind
         ELSE github_installation_rate_limit_circuits.last_error_kind
       END`,
    [params.installationId, params.openUntil, params.lastErrorKind],
  );
}

export async function getSharedRateLimitCircuit(
  client: Pool | PoolClient,
  installationId: number,
): Promise<SharedRateLimitCircuitRow | null> {
  const row = await queryOne<{
    installation_id: string;
    open_until: Date;
    last_error_kind: string;
  }>(
    client,
    `SELECT installation_id, open_until, last_error_kind
       FROM github_installation_rate_limit_circuits
      WHERE installation_id = $1`,
    [installationId],
  );
  return row
    ? {
        installationId: Number(row.installation_id),
        openUntil: row.open_until,
        lastErrorKind: row.last_error_kind,
      }
    : null;
}

export async function isSharedRateLimitCircuitOpen(
  client: Pool | PoolClient,
  installationId: number,
  now: Date = new Date(),
): Promise<boolean> {
  const row = await getSharedRateLimitCircuit(client, installationId);
  return row != null && row.openUntil.getTime() > now.getTime();
}

export async function openSharedRateLimitCircuit(
  client: Pool | PoolClient,
  params: {
    readonly installationId: number;
    readonly lastErrorKind: string;
    readonly cooldownMs?: number;
    readonly now?: Date;
  },
): Promise<Date> {
  const openUntil = new Date(
    (params.now ?? new Date()).getTime() +
      (params.cooldownMs ?? SHARED_RATE_LIMIT_CIRCUIT_COOLDOWN_MS),
  );
  await upsertSharedRateLimitCircuit(client, {
    installationId: params.installationId,
    openUntil,
    lastErrorKind: params.lastErrorKind,
  });
  return openUntil;
}

export function openSharedRateLimitCircuitBestEffort(
  client: Pool | PoolClient | undefined,
  params: {
    readonly installationId: number;
    readonly lastErrorKind: string;
    readonly cooldownMs?: number;
  },
) {
  if (client == null || !Number.isFinite(params.installationId) || params.installationId <= 0)
    return;
  void openSharedRateLimitCircuit(client, params).catch((error: unknown) => {
    logWarn(
      "github_shared_rate_limit_circuit_upsert_failed",
      circuitCorrelationContext(undefined, {
        installationId: params.installationId,
        kind: params.lastErrorKind,
        lastErrorKind: params.lastErrorKind,
        message: sanitizeLogMessage(errorMessage(error)),
      }),
    );
  });
}
