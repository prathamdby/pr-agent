import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { CronExpressionParser } from "cron-parser";
import { AppError } from "../errors/appError.ts";
import { assertNoWildcardMutationConfig } from "../security/actorAdmission.ts";
import type { GitSandboxMode } from "../security/contracts.ts";

import {
  DEFAULT_ASK_ACTOR_BURST,
  DEFAULT_ASK_ACTOR_MAX_OUTSTANDING,
  DEFAULT_ASK_ACTOR_REFILL_SECONDS,
  DEFAULT_ASK_INSTALLATION_BURST,
  DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING,
  DEFAULT_ASK_INSTALLATION_REFILL_SECONDS,
  DEFAULT_ASK_PROVIDER_BUDGET_TOKENS,
  DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
  DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS,
  DEFAULT_ASK_REPOSITORY_BURST,
  DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING,
  DEFAULT_ASK_REPOSITORY_REFILL_SECONDS,
  SEALED_MODELS_JSON_PATH,
  WEBHOOK_MAX_BODY_BYTES,
  WORKER_HEALTH_DEFAULT_HOST,
  WEBHOOK_TIMEOUT_MS,
  checkOperatorEndpointUrl,
} from "./constants.ts";

export function assertDirectOrSessionDatabaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port;
  const pgbouncerParam = parsed.searchParams.get("pgbouncer")?.toLowerCase();
  const poolModeParam = parsed.searchParams.get("pool_mode")?.toLowerCase();
  const isPooledHost = host.endsWith("-pooler") || host.includes("-pooler.");
  const isTransactionPooler =
    port === "6543" ||
    isPooledHost ||
    pgbouncerParam === "true" ||
    pgbouncerParam === "1" ||
    poolModeParam === "transaction";
  if (isTransactionPooler) {
    throw new AppError({
      domain: "config",
      kind: "invalid_database_url",
      message:
        "DATABASE_URL points to a transaction-mode connection pooler; pr-agent requires a direct or session-mode PostgreSQL connection for session advisory locks, startup timeouts, and LISTEN/NOTIFY",
      context: { host, port: port || undefined },
    });
  }
  return trimmed;
}

function requireSafeOperatorEndpointUrl(rawUrl: string, fieldName: string): string {
  const checked = checkOperatorEndpointUrl(rawUrl, fieldName);
  if (!checked.ok) {
    throw new AppError({
      domain: "config",
      kind: "invalid_enum",
      message: checked.message,
      context: { reason: checked.reason, ...checked.detail },
    });
  }
  return checked.url;
}

export const MODELS_JSON_FILENAME = "models.json";

export type ResolveModelsJsonPathOptions = {
  readonly explicitPath?: string | null;
  readonly sealedPath?: string;
};

export function resolveModelsJsonPath(options: ResolveModelsJsonPathOptions = {}): string | null {
  const explicit = options.explicitPath?.trim();
  if (explicit) {
    const targetPath = isAbsolute(explicit) ? explicit : resolve(explicit);
    if (!existsSync(targetPath)) {
      throw new AppError({
        domain: "settings",
        kind: "models_json_path_not_found",
        message: `MODELS_JSON_PATH "${targetPath}" does not exist`,
        context: { path: targetPath },
      });
    }
    return targetPath;
  }
  const sealedPath = options.sealedPath ?? SEALED_MODELS_JSON_PATH;
  return existsSync(sealedPath) ? sealedPath : null;
}

export function defaultModelsJsonCandidatePath(): string {
  return SEALED_MODELS_JSON_PATH;
}
import {
  COMMAND_FEATURE_MODES,
  DEFAULT_ACK_CONCURRENCY,
  DEFAULT_AGENT_EVENTS_ENABLED,
  DEFAULT_AGENT_EVENTS_RETENTION_SECONDS,
  DEFAULT_AGENT_WORK_RETENTION_SECONDS,
  DEFAULT_ASK_CONCURRENCY,
  DEFAULT_DESCRIPTION_CONCURRENCY,
  DEFAULT_FEATURE_ASK,
  DEFAULT_FEATURE_COMMIT_STATUS,
  DEFAULT_FEATURE_DESCRIBE,
  DEFAULT_FEATURE_REVIEW,
  DEFAULT_FEATURE_REVIEW_CADENCE,
  DEFAULT_FEATURE_REVIEW_LABELS,
  DEFAULT_FEATURE_TITLE_REWRITE,
  DEFAULT_FEATURE_VERIFICATION,
  DEFAULT_GIT_SANDBOX_MODE,
  DEFAULT_INSTALLATION_GROUP_CONCURRENCY,
  DEFAULT_LOG_LEVEL,
  DEFAULT_LOG_REDACT,
  DEFAULT_MAINTAINER_DECISION_ASSOCIATIONS,
  DEFAULT_PI_FALLBACK_MODEL,
  DEFAULT_PI_FALLBACK_PROVIDER,
  DEFAULT_PI_MODEL,
  DEFAULT_PI_ORCHESTRATOR_MODEL,
  DEFAULT_PI_ORCHESTRATOR_PROVIDER,
  DEFAULT_PI_PROVIDER,
  DEFAULT_PI_PROVIDER_MAX_RETRY_DELAY_MS,
  DEFAULT_PI_PROVIDER_RETRY_MAX,
  DEFAULT_PI_THINKING_CEILING,
  DEFAULT_PORT,
  DEFAULT_POSTHOG_CAPTURE_AI_CONTENT,
  DEFAULT_POSTHOG_HOST,
  DEFAULT_POSTHOG_PROJECT_TOKEN,
  DEFAULT_PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS,
  DEFAULT_PR_ACTOR_LEASE_TTL_SECONDS,
  DEFAULT_PROVIDER_PROMPT_TIMEOUT_MS,
  DEFAULT_QUEUE_DELETE_AFTER_SECONDS,
  DEFAULT_QUEUE_EXPIRE_IN_SECONDS,
  DEFAULT_QUEUE_HEARTBEAT_SECONDS,
  DEFAULT_QUEUE_POLLING_INTERVAL_SECONDS,
  DEFAULT_QUEUE_RETENTION_SECONDS,
  DEFAULT_QUEUE_RETRY_DELAY_MAX_SECONDS,
  DEFAULT_QUEUE_RETRY_DELAY_SECONDS,
  DEFAULT_QUEUE_RETRY_LIMIT,
  DEFAULT_RETENTION_CRON,
  DEFAULT_RETENTION_ENABLED,
  DEFAULT_REVIEW_CHECK_FAIL_SEVERITY,
  DEFAULT_REVIEW_CONCURRENCY,
  DEFAULT_REVIEW_SPECIALIST_TIMEOUT_MS,
  DEFAULT_REVIEW_TESTS_EVIDENCE,
  DEFAULT_ROLE,
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
  DEFAULT_SLASH_ALLOWED_ASSOCIATIONS,
  DEFAULT_STRICT_ROLE_SECRETS,
  DEFAULT_VERIFICATION_CONCURRENCY,
  DEFAULT_WEBHOOK_EVENTS_RETENTION_SECONDS,
  DESCRIBE_FEATURE_MODES,
  ENV,
  EXTERNAL_ENV,
  GIT_SANDBOX_MODES,
  GITHUB_AUTHOR_ASSOCIATIONS,
  LOG_LEVELS,
  PI_THINKING_CEILINGS,
  REVIEW_CADENCE_MODES,
  REVIEW_CHECK_FAIL_SEVERITIES,
  REVIEW_FEATURE_MODES,
  REVIEW_LABELS_MODES,
  ROLE_VALUES,
  VERIFICATION_FEATURE_MODES,
  type Features,
  type ReviewCheckFailSeverity,
} from "./envKeys.ts";
import { MAX_INLINE_REVIEW_COMMENTS, MAX_THREAD_PUBLISH_CALLS } from "./reviewConstants.ts";
const ALLOWED_ASSOCIATIONS = new Set<string>(GITHUB_AUTHOR_ASSOCIATIONS);

export type Config = {
  readonly runtime: {
    readonly port: number;
    readonly workerHealthHost: string;
    readonly databaseUrl: string;
    readonly role: "web" | "worker";
  };
  readonly github: {
    readonly appId: string;
    readonly privateKey: string;
  };
  readonly webhook: {
    readonly secret: string;
    readonly timeoutMs: number;
    readonly maxBodyBytes: number;
  };
  readonly associations: {
    readonly slashAllowed: ReadonlySet<string>;
    readonly maintainerDecision: ReadonlySet<string>;
  };
  readonly features: Features;
  readonly models: {
    readonly provider: string;
    readonly model: string;
    readonly orchestratorProvider: string;
    readonly orchestratorModel: string;
    readonly fallbackProvider: string;
    readonly fallbackModel: string;
    readonly thinkingCeiling: (typeof PI_THINKING_CEILINGS)[number];
    readonly api: string;
    readonly jsonPath: string | null;
    readonly providerKeys: {
      readonly openai: string;
      readonly anthropic: string;
      readonly google: string;
    };
  };
  readonly provider: {
    readonly promptTimeoutMs: number;
    readonly retryMax: number;
    readonly maxRetryDelayMs: number;
  };
  readonly agentEvents: {
    readonly enabled: boolean;
    readonly retentionSeconds: number;
  };
  readonly review: {
    readonly specialistTimeoutMs: number;
    readonly testsEvidence: boolean;
    readonly checkFailSeverity: ReviewCheckFailSeverity;
    readonly maxInlineComments: number;
    readonly maxThreadPublishCalls: number;
  };
  readonly concurrency: {
    readonly review: number;
    readonly ask: number;
    readonly ack: number;
    readonly description: number;
    readonly verification: number;
    readonly installationGroup: number;
  };
  readonly ask: {
    readonly actorMaxOutstanding: number;
    readonly repositoryMaxOutstanding: number;
    readonly installationMaxOutstanding: number;
    readonly actorBurst: number;
    readonly repositoryBurst: number;
    readonly installationBurst: number;
    readonly actorRefillSeconds: number;
    readonly repositoryRefillSeconds: number;
    readonly installationRefillSeconds: number;
    readonly providerBudgetTokens: number;
    readonly providerBudgetWindowSeconds: number;
    readonly providerReservationTokens: number;
  };
  readonly queue: {
    readonly retryLimit: number;
    readonly retryDelaySeconds: number;
    readonly retryDelayMaxSeconds: number;
    readonly expireInSeconds: number;
    readonly prActorLeaseTtlSeconds: number;
    readonly prActorLeaseRenewalIntervalSeconds: number;
    readonly heartbeatSeconds: number;
    readonly pollingIntervalSeconds: number;
    readonly retentionSeconds: number;
    readonly deleteAfterSeconds: number;
    readonly shutdownDrainTimeoutSeconds: number;
  };
  readonly retention: {
    readonly webhookEventsSeconds: number;
    readonly agentWorkSeconds: number;
    readonly cron: string;
    readonly enabled: boolean;
  };
  readonly posthog: {
    readonly projectToken: string;
    readonly host: string;
    readonly captureAiContent?: boolean;
  };
  readonly security?: {
    readonly strictRoleSecrets: boolean;
    readonly gitSandboxMode: GitSandboxMode;
  };
  readonly logging: {
    readonly level: "debug" | "info" | "warn" | "error";
    readonly pretty: boolean;
    readonly redact: boolean;
  };
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new AppError({
      domain: "config",
      kind: "missing_env",
      message: `Missing required environment variable: ${name}`,
      context: { name },
    });
  }
  return value;
}

function optionalEnv(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function readNum(
  name: string,
  fallback: number,
  accept: (value: number) => boolean,
  message: string,
): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!accept(value)) {
    throw new AppError({ domain: "config", kind: "invalid_number", message, context: { name } });
  }
  return value;
}

const posNum = (name: string, def: number) =>
  readNum(name, def, (v) => Number.isFinite(v) && v >= 1, `${name} must be a positive number`);

const nonNegNum = (name: string, def: number) =>
  readNum(
    name,
    def,
    (v) => Number.isFinite(v) && v >= 0,
    `${name} must be zero or a positive number`,
  );

const posInt = (name: string, def: number) =>
  readNum(
    name,
    def,
    (v) => Number.isSafeInteger(v) && v >= 1,
    `${name} must be a positive integer`,
  );

const nonNegInt = (name: string, def: number) =>
  readNum(
    name,
    def,
    (v) => Number.isSafeInteger(v) && v >= 0,
    `${name} must be zero or a non-negative integer`,
  );

function readEnum<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const value = optionalEnv(name, fallback);
  const found = allowed.find((candidate) => candidate === value);
  if (found !== undefined) return found;
  throw new AppError({
    domain: "config",
    kind: "invalid_enum",
    message: `${name} must be one of ${allowed.join(", ")}`,
    context: { name, allowed },
  });
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  if (raw !== "true" && raw !== "false") {
    throw new AppError({
      domain: "config",
      kind: "invalid_enum",
      message: `${name} must be one of true, false`,
      context: { name, allowed: ["true", "false"] },
    });
  }
  return raw === "true";
}

function readCron(name: string, fallback: string): string {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const value = raw.trim();
  try {
    CronExpressionParser.parse(value, { tz: "UTC", strict: false });
  } catch {
    throw new AppError({
      domain: "config",
      kind: "invalid_cron",
      message: `${name} must be a valid cron expression`,
      context: { name },
    });
  }
  return value;
}

function looksLikePem(value: string): boolean {
  return value.includes("-----BEGIN ") && value.includes("PRIVATE KEY-----");
}

export function normalizeGithubAppPrivateKey(raw: string): string {
  const trimmed = raw.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1)
      : trimmed;
  let key = unquoted.replace(/\\n/g, "\n");
  if (!looksLikePem(key)) {
    const compact = unquoted.replace(/\s/g, "");
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0) {
      const decoded = Buffer.from(compact, "base64").toString("utf8").trim();
      if (looksLikePem(decoded)) key = decoded.replace(/\\n/g, "\n");
    }
  }
  try {
    crypto.createPrivateKey(key);
  } catch {
    throw new AppError({
      domain: "config",
      kind: "invalid_github_app_private_key",
      message:
        "GITHUB_APP_PRIVATE_KEY must be a valid unencrypted PEM private key. Use the GitHub App private key content with real newlines, escaped \\n newlines, or base64-encoded PEM.",
    });
  }
  return key;
}

function readAssociations(
  name: string,
  fallback: string,
  allowWildcard: boolean,
): ReadonlySet<string> {
  const values = optionalEnv(name, fallback)
    .split(",")
    .map((v) => v.trim().toUpperCase());
  if (allowWildcard && values.length === 1 && values[0] === "*") return new Set(["*"]);
  for (const value of values) {
    if (!ALLOWED_ASSOCIATIONS.has(value)) {
      throw new AppError({
        domain: "config",
        kind: "invalid_enum",
        message: `${name} must be ${allowWildcard ? '"*" or ' : ""}one or more of ${GITHUB_AUTHOR_ASSOCIATIONS.join(", ")}`,
        context: { name, allowed: GITHUB_AUTHOR_ASSOCIATIONS },
      });
    }
  }
  return new Set(values);
}

async function readModels(role: "web" | "worker"): Promise<Config["models"]> {
  const provider = optionalEnv(ENV.PI_PROVIDER, DEFAULT_PI_PROVIDER);
  const model = optionalEnv(ENV.PI_MODEL, DEFAULT_PI_MODEL);
  const orchestratorProvider = optionalEnv(
    ENV.PI_ORCHESTRATOR_PROVIDER,
    DEFAULT_PI_ORCHESTRATOR_PROVIDER,
  ).trim();
  const orchestratorModel = optionalEnv(
    ENV.PI_ORCHESTRATOR_MODEL,
    DEFAULT_PI_ORCHESTRATOR_MODEL,
  ).trim();
  const fallbackProvider = optionalEnv(
    ENV.PI_FALLBACK_PROVIDER,
    DEFAULT_PI_FALLBACK_PROVIDER,
  ).trim();
  const fallbackModel = optionalEnv(ENV.PI_FALLBACK_MODEL, DEFAULT_PI_FALLBACK_MODEL).trim();
  if (Boolean(fallbackProvider) !== Boolean(fallbackModel)) {
    throw new AppError({
      domain: "config",
      kind: "fallback_model_incomplete",
      message:
        "PI_FALLBACK_PROVIDER and PI_FALLBACK_MODEL must both be set to enable fallback, or both left empty to disable it",
      context: { piFallbackProvider: fallbackProvider, piFallbackModel: fallbackModel },
    });
  }
  const jsonPath = resolveModelsJsonPath({
    explicitPath: optionalEnv(ENV.MODELS_JSON_PATH, "").trim() || null,
  });
  const catalogCandidatePath = jsonPath ?? defaultModelsJsonCandidatePath();
  let api = "web-unvalidated";
  if (role === "worker") {
    const { assertPiModelSelection } = await import("../agent/runtime/modelsCatalog.ts");
    api = await assertPiModelSelection({
      modelsJsonPath: jsonPath,
      piProvider: provider,
      piModel: model,
      catalogCandidatePath,
    });
    if (orchestratorProvider || orchestratorModel) {
      await assertPiModelSelection({
        modelsJsonPath: jsonPath,
        piProvider: orchestratorProvider || provider,
        piModel: orchestratorModel || model,
        catalogCandidatePath,
      });
    }
    if (fallbackProvider && fallbackModel) {
      await assertPiModelSelection({
        modelsJsonPath: jsonPath,
        piProvider: fallbackProvider,
        piModel: fallbackModel,
        catalogCandidatePath,
      });
    }
  }
  return {
    provider,
    model,
    orchestratorProvider,
    orchestratorModel,
    fallbackProvider,
    fallbackModel,
    thinkingCeiling: readEnum(
      ENV.PI_THINKING_CEILING,
      PI_THINKING_CEILINGS,
      DEFAULT_PI_THINKING_CEILING,
    ),
    api,
    jsonPath,
    providerKeys:
      role === "worker"
        ? {
            openai: optionalEnv(EXTERNAL_ENV.OPENAI_API_KEY, ""),
            anthropic: optionalEnv(EXTERNAL_ENV.ANTHROPIC_API_KEY, ""),
            google: optionalEnv(EXTERNAL_ENV.GOOGLE_GENERATIVE_AI_API_KEY, ""),
          }
        : {
            openai: "",
            anthropic: "",
            google: "",
          },
  };
}

const WEB_FORBIDDEN_ENV_KEYS: readonly string[] = [
  ENV.GITHUB_APP_PRIVATE_KEY,
  EXTERNAL_ENV.OPENAI_API_KEY,
  EXTERNAL_ENV.ANTHROPIC_API_KEY,
  EXTERNAL_ENV.GOOGLE_GENERATIVE_AI_API_KEY,
  "GEMINI_API_KEY",
];

const WORKER_FORBIDDEN_ENV_KEYS: readonly string[] = [ENV.WEBHOOK_SECRET];

function enforceOrScrubRoleSecrets(role: "web" | "worker", strictRoleSecrets: boolean): void {
  const forbiddenKeys = role === "web" ? WEB_FORBIDDEN_ENV_KEYS : WORKER_FORBIDDEN_ENV_KEYS;
  const present: string[] = [];
  for (const key of forbiddenKeys) {
    const value = process.env[key];
    if (typeof value === "string" && value.trim().length > 0) {
      present.push(key);
    }
  }
  if (strictRoleSecrets && present.length > 0) {
    throw new AppError({
      domain: "config",
      kind: "invalid_enum",
      message: `ROLE=${role} with STRICT_ROLE_SECRETS=true forbids secret env vars: ${present.join(", ")}`,
      context: { reason: "forbidden_role_secret", role, forbiddenEnvKeys: present },
    });
  }
  for (const key of forbiddenKeys) {
    delete process.env[key];
  }
}

export async function loadConfig(): Promise<Config> {
  const role = readEnum(ENV.ROLE, ROLE_VALUES, DEFAULT_ROLE);
  const strictRoleSecrets = readBool(ENV.STRICT_ROLE_SECRETS, DEFAULT_STRICT_ROLE_SECRETS);
  const gitSandboxMode = readEnum(
    ENV.GIT_SANDBOX_MODE,
    GIT_SANDBOX_MODES,
    DEFAULT_GIT_SANDBOX_MODE,
  );
  const databaseUrl = assertDirectOrSessionDatabaseUrl(requireEnv(ENV.DATABASE_URL));
  const runtime = {
    port: readNum(
      ENV.PORT,
      DEFAULT_PORT,
      (v) => Number.isSafeInteger(v) && v >= 1 && v <= 65535,
      "PORT must be an integer between 1 and 65535",
    ),
    workerHealthHost:
      optionalEnv(ENV.WORKER_HEALTH_HOST, WORKER_HEALTH_DEFAULT_HOST).trim() ||
      WORKER_HEALTH_DEFAULT_HOST,
    databaseUrl,
    role,
  };
  enforceOrScrubRoleSecrets(role, strictRoleSecrets);
  const github =
    role === "worker"
      ? {
          appId: requireEnv(ENV.GITHUB_APP_ID),
          privateKey: normalizeGithubAppPrivateKey(requireEnv(ENV.GITHUB_APP_PRIVATE_KEY)),
        }
      : {
          appId: optionalEnv(ENV.GITHUB_APP_ID, "").trim(),
          privateKey: "",
        };
  const webhook =
    role === "web"
      ? {
          secret: requireEnv(ENV.WEBHOOK_SECRET),
          timeoutMs: WEBHOOK_TIMEOUT_MS,
          maxBodyBytes: WEBHOOK_MAX_BODY_BYTES,
        }
      : {
          secret: "",
          timeoutMs: WEBHOOK_TIMEOUT_MS,
          maxBodyBytes: WEBHOOK_MAX_BODY_BYTES,
        };
  const models = await readModels(role);
  const promptTimeoutMs = posNum(
    ENV.PROVIDER_PROMPT_TIMEOUT_MS,
    DEFAULT_PROVIDER_PROMPT_TIMEOUT_MS,
  );
  const maxRetryDelayMs = posNum(
    ENV.PI_PROVIDER_MAX_RETRY_DELAY_MS,
    DEFAULT_PI_PROVIDER_MAX_RETRY_DELAY_MS,
  );
  if (maxRetryDelayMs >= promptTimeoutMs) {
    throw new AppError({
      domain: "config",
      kind: "invalid_number",
      message: `${ENV.PI_PROVIDER_MAX_RETRY_DELAY_MS} must be less than ${ENV.PROVIDER_PROMPT_TIMEOUT_MS}`,
      context: {
        name: ENV.PI_PROVIDER_MAX_RETRY_DELAY_MS,
        piProviderMaxRetryDelayMs: maxRetryDelayMs,
        providerPromptTimeoutMs: promptTimeoutMs,
      },
    });
  }

  const reviewMode = readEnum(ENV.FEATURE_REVIEW, REVIEW_FEATURE_MODES, DEFAULT_FEATURE_REVIEW);
  const reviewCadence = readEnum(
    ENV.FEATURE_REVIEW_CADENCE,
    REVIEW_CADENCE_MODES,
    DEFAULT_FEATURE_REVIEW_CADENCE,
  );
  if (reviewCadence === "every_push" && reviewMode === "manual") {
    throw new AppError({
      domain: "config",
      kind: "invalid_enum",
      message:
        "FEATURE_REVIEW_CADENCE=every_push is invalid with FEATURE_REVIEW=manual. Valid pairs are once with manual, auto, or approval, and every_push with auto or approval.",
      context: {
        name: ENV.FEATURE_REVIEW_CADENCE,
        allowed: [
          "once+manual",
          "once+auto",
          "once+approval",
          "every_push+auto",
          "every_push+approval",
        ],
      },
    });
  }

  const providerBudgetTokens = nonNegInt(
    ENV.ASK_PROVIDER_BUDGET_TOKENS,
    DEFAULT_ASK_PROVIDER_BUDGET_TOKENS,
  );
  const providerReservationTokens = posInt(
    ENV.ASK_PROVIDER_RESERVATION_TOKENS,
    DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS,
  );
  if (providerBudgetTokens > 0 && providerReservationTokens > providerBudgetTokens) {
    throw new AppError({
      domain: "config",
      kind: "invalid_number",
      message: `${ENV.ASK_PROVIDER_RESERVATION_TOKENS} must not exceed ${ENV.ASK_PROVIDER_BUDGET_TOKENS} when the provider budget is enabled`,
      context: {
        name: ENV.ASK_PROVIDER_RESERVATION_TOKENS,
        askProviderBudgetTokens: providerBudgetTokens,
        askProviderReservationTokens: providerReservationTokens,
      },
    });
  }

  const prActorLeaseTtlSeconds = posNum(
    ENV.PR_ACTOR_LEASE_TTL_SECONDS,
    DEFAULT_PR_ACTOR_LEASE_TTL_SECONDS,
  );
  const prActorLeaseRenewalIntervalSeconds = posNum(
    ENV.PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS,
    DEFAULT_PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS,
  );
  if (prActorLeaseRenewalIntervalSeconds >= prActorLeaseTtlSeconds) {
    throw new AppError({
      domain: "config",
      kind: "invalid_number",
      message: `${ENV.PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS} must be less than ${ENV.PR_ACTOR_LEASE_TTL_SECONDS}`,
      context: {
        name: ENV.PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS,
        prActorLeaseTtlSeconds,
        prActorLeaseRenewalIntervalSeconds,
      },
    });
  }

  const associations = {
    slashAllowed: readAssociations(
      ENV.SLASH_ALLOWED_ASSOCIATIONS,
      DEFAULT_SLASH_ALLOWED_ASSOCIATIONS,
      true,
    ),
    maintainerDecision: readAssociations(
      ENV.MAINTAINER_DECISION_ASSOCIATIONS,
      DEFAULT_MAINTAINER_DECISION_ASSOCIATIONS,
      false,
    ),
  };
  assertNoWildcardMutationConfig(associations.slashAllowed);
  assertNoWildcardMutationConfig(associations.maintainerDecision);

  return {
    runtime,
    github,
    webhook,
    associations,
    features: {
      review: reviewMode,
      reviewCadence,
      describe: readEnum(ENV.FEATURE_DESCRIBE, DESCRIBE_FEATURE_MODES, DEFAULT_FEATURE_DESCRIBE),
      verification: readEnum(
        ENV.FEATURE_VERIFICATION,
        VERIFICATION_FEATURE_MODES,
        DEFAULT_FEATURE_VERIFICATION,
      ),
      ask: readEnum(ENV.FEATURE_ASK, COMMAND_FEATURE_MODES, DEFAULT_FEATURE_ASK),
      reviewLabels: readEnum(
        ENV.FEATURE_REVIEW_LABELS,
        REVIEW_LABELS_MODES,
        DEFAULT_FEATURE_REVIEW_LABELS,
      ),
      commitStatus: readBool(ENV.FEATURE_COMMIT_STATUS, DEFAULT_FEATURE_COMMIT_STATUS),
      titleRewrite: readBool(ENV.FEATURE_TITLE_REWRITE, DEFAULT_FEATURE_TITLE_REWRITE),
    },
    models,
    provider: {
      promptTimeoutMs,
      retryMax: nonNegInt(ENV.PI_PROVIDER_RETRY_MAX, DEFAULT_PI_PROVIDER_RETRY_MAX),
      maxRetryDelayMs,
    },
    agentEvents: {
      enabled: readBool(ENV.AGENT_EVENTS_ENABLED, DEFAULT_AGENT_EVENTS_ENABLED),
      retentionSeconds: nonNegNum(
        ENV.AGENT_EVENTS_RETENTION_SECONDS,
        DEFAULT_AGENT_EVENTS_RETENTION_SECONDS,
      ),
    },
    review: {
      testsEvidence: readBool(ENV.REVIEW_TESTS_EVIDENCE, DEFAULT_REVIEW_TESTS_EVIDENCE),
      checkFailSeverity: readEnum(
        ENV.REVIEW_CHECK_FAIL_SEVERITY,
        REVIEW_CHECK_FAIL_SEVERITIES,
        DEFAULT_REVIEW_CHECK_FAIL_SEVERITY,
      ),
      specialistTimeoutMs: posNum(
        ENV.REVIEW_SPECIALIST_TIMEOUT_MS,
        DEFAULT_REVIEW_SPECIALIST_TIMEOUT_MS,
      ),
      maxInlineComments: MAX_INLINE_REVIEW_COMMENTS,
      maxThreadPublishCalls: MAX_THREAD_PUBLISH_CALLS,
    },
    concurrency: {
      review: posNum(ENV.REVIEW_CONCURRENCY, DEFAULT_REVIEW_CONCURRENCY),
      ask: posNum(ENV.ASK_CONCURRENCY, DEFAULT_ASK_CONCURRENCY),
      ack: posNum(ENV.ACK_CONCURRENCY, DEFAULT_ACK_CONCURRENCY),
      description: posNum(ENV.DESCRIPTION_CONCURRENCY, DEFAULT_DESCRIPTION_CONCURRENCY),
      verification: posNum(ENV.VERIFICATION_CONCURRENCY, DEFAULT_VERIFICATION_CONCURRENCY),
      installationGroup: posNum(
        ENV.INSTALLATION_GROUP_CONCURRENCY,
        DEFAULT_INSTALLATION_GROUP_CONCURRENCY,
      ),
    },
    ask: {
      actorMaxOutstanding: posInt(ENV.ASK_ACTOR_MAX_OUTSTANDING, DEFAULT_ASK_ACTOR_MAX_OUTSTANDING),
      repositoryMaxOutstanding: posInt(
        ENV.ASK_REPOSITORY_MAX_OUTSTANDING,
        DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING,
      ),
      installationMaxOutstanding: posInt(
        ENV.ASK_INSTALLATION_MAX_OUTSTANDING,
        DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING,
      ),
      actorBurst: posInt(ENV.ASK_ACTOR_BURST, DEFAULT_ASK_ACTOR_BURST),
      repositoryBurst: posInt(ENV.ASK_REPOSITORY_BURST, DEFAULT_ASK_REPOSITORY_BURST),
      installationBurst: posInt(ENV.ASK_INSTALLATION_BURST, DEFAULT_ASK_INSTALLATION_BURST),
      actorRefillSeconds: posNum(ENV.ASK_ACTOR_REFILL_SECONDS, DEFAULT_ASK_ACTOR_REFILL_SECONDS),
      repositoryRefillSeconds: posNum(
        ENV.ASK_REPOSITORY_REFILL_SECONDS,
        DEFAULT_ASK_REPOSITORY_REFILL_SECONDS,
      ),
      installationRefillSeconds: posNum(
        ENV.ASK_INSTALLATION_REFILL_SECONDS,
        DEFAULT_ASK_INSTALLATION_REFILL_SECONDS,
      ),
      providerBudgetTokens,
      providerBudgetWindowSeconds: posNum(
        ENV.ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
        DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
      ),
      providerReservationTokens,
    },
    queue: {
      retryLimit: nonNegNum(ENV.QUEUE_RETRY_LIMIT, DEFAULT_QUEUE_RETRY_LIMIT),
      retryDelaySeconds: nonNegNum(
        ENV.QUEUE_RETRY_DELAY_SECONDS,
        DEFAULT_QUEUE_RETRY_DELAY_SECONDS,
      ),
      retryDelayMaxSeconds: posNum(
        ENV.QUEUE_RETRY_DELAY_MAX_SECONDS,
        DEFAULT_QUEUE_RETRY_DELAY_MAX_SECONDS,
      ),
      expireInSeconds: posNum(ENV.QUEUE_EXPIRE_IN_SECONDS, DEFAULT_QUEUE_EXPIRE_IN_SECONDS),
      prActorLeaseTtlSeconds,
      prActorLeaseRenewalIntervalSeconds,
      heartbeatSeconds: readNum(
        ENV.QUEUE_HEARTBEAT_SECONDS,
        DEFAULT_QUEUE_HEARTBEAT_SECONDS,
        (v) => Number.isFinite(v) && v >= 10,
        "QUEUE_HEARTBEAT_SECONDS must be at least 10",
      ),
      pollingIntervalSeconds: readNum(
        ENV.QUEUE_POLLING_INTERVAL_SECONDS,
        DEFAULT_QUEUE_POLLING_INTERVAL_SECONDS,
        (v) => Number.isFinite(v) && v >= 0.5,
        "QUEUE_POLLING_INTERVAL_SECONDS must be at least 0.5",
      ),
      retentionSeconds: posNum(ENV.QUEUE_RETENTION_SECONDS, DEFAULT_QUEUE_RETENTION_SECONDS),
      deleteAfterSeconds: nonNegNum(
        ENV.QUEUE_DELETE_AFTER_SECONDS,
        DEFAULT_QUEUE_DELETE_AFTER_SECONDS,
      ),
      shutdownDrainTimeoutSeconds: posNum(
        ENV.SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
        DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
      ),
    },
    retention: {
      webhookEventsSeconds: posNum(
        ENV.WEBHOOK_EVENTS_RETENTION_SECONDS,
        DEFAULT_WEBHOOK_EVENTS_RETENTION_SECONDS,
      ),
      agentWorkSeconds: posNum(
        ENV.AGENT_WORK_RETENTION_SECONDS,
        DEFAULT_AGENT_WORK_RETENTION_SECONDS,
      ),
      cron: readCron(ENV.RETENTION_CRON, DEFAULT_RETENTION_CRON),
      enabled: readBool(ENV.RETENTION_ENABLED, DEFAULT_RETENTION_ENABLED),
    },
    posthog: {
      projectToken: optionalEnv(ENV.POSTHOG_PROJECT_TOKEN, DEFAULT_POSTHOG_PROJECT_TOKEN),
      host: (() => {
        const rawHost = optionalEnv(ENV.POSTHOG_HOST, DEFAULT_POSTHOG_HOST).trim();
        return rawHost.length > 0 ? requireSafeOperatorEndpointUrl(rawHost, ENV.POSTHOG_HOST) : "";
      })(),
      captureAiContent: readBool(
        ENV.POSTHOG_CAPTURE_AI_CONTENT,
        DEFAULT_POSTHOG_CAPTURE_AI_CONTENT,
      ),
    },
    security: {
      strictRoleSecrets,
      gitSandboxMode,
    },
    logging: {
      level: readEnum(ENV.LOG_LEVEL, LOG_LEVELS, DEFAULT_LOG_LEVEL),
      pretty: readBool(ENV.LOG_PRETTY, process.env.NODE_ENV !== "production"),
      redact: readBool(ENV.LOG_REDACT, DEFAULT_LOG_REDACT),
    },
  };
}
