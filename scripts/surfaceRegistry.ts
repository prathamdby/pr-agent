import fs from "node:fs";
import path from "node:path";
import {
  ACK_QUEUE,
  ASK_QUEUE,
  CI_PROJECTION_QUEUE,
  COMMAND_FEATURE_MODES,
  DEFAULT_ACK_CONCURRENCY,
  DEFAULT_AGENT_EVENTS_ENABLED,
  DEFAULT_AGENT_EVENTS_RETENTION_SECONDS,
  DEFAULT_AGENT_WORK_RETENTION_SECONDS,
  DEFAULT_ASK_ACTOR_BURST,
  DEFAULT_ASK_ACTOR_MAX_OUTSTANDING,
  DEFAULT_ASK_ACTOR_REFILL_SECONDS,
  DEFAULT_ASK_CONCURRENCY,
  DEFAULT_ASK_INSTALLATION_BURST,
  DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING,
  DEFAULT_ASK_INSTALLATION_REFILL_SECONDS,
  DEFAULT_ASK_PROVIDER_BUDGET_TOKENS,
  DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
  DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS,
  DEFAULT_ASK_REPOSITORY_BURST,
  DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING,
  DEFAULT_ASK_REPOSITORY_REFILL_SECONDS,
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
  DESCRIPTION_QUEUE,
  ENV,
  EXTERNAL_ENV,
  GIT_SANDBOX_MODES,
  GITHUB_AUTHOR_ASSOCIATIONS,
  LOG_LEVELS,
  PI_THINKING_CEILINGS,
  REVIEW_CADENCE_MODES,
  REVIEW_CHECK_FAIL_SEVERITIES,
  REVIEW_FEATURE_MODES,
  RETENTION_QUEUE,
  REVIEW_LABELS_MODES,
  REVIEW_QUEUE,
  ROLE_VALUES,
  VERIFICATION_FEATURE_MODES,
  VERIFICATION_QUEUE,
  WORKER_HEALTH_DEFAULT_HOST,
} from "../src/settings/index.ts";

export type EnvKey = (typeof ENV)[keyof typeof ENV];
export type ExternalEnvKey = (typeof EXTERNAL_ENV)[keyof typeof EXTERNAL_ENV];
export type AnyEnvKey = EnvKey | ExternalEnvKey;
export type FeatureEnvKey = Extract<EnvKey, `FEATURE_${string}`>;
export type ConfigDocSection = "features" | "required" | "tuning";

export type EnvDefaultSpec =
  | { readonly kind: "required" }
  | { readonly kind: "empty" }
  | { readonly kind: "value"; readonly value: string | number | boolean }
  | { readonly kind: "conditional"; readonly docText: string };

export type EnvSurfaceSpec = {
  readonly label: string;
  readonly docSection: ConfigDocSection;
  readonly defaultSpec: EnvDefaultSpec;
  readonly docDefaultOverride?: string;
  readonly allowedValues?: readonly (string | boolean)[];
  readonly notes: string;
  readonly exampleValue?: string;
  readonly exampleComments?: readonly string[];
  readonly blankLineBefore?: boolean;
};

export type ExternalEnvSurfaceSpec = {
  readonly purpose: string;
  readonly exampleValue: string;
  readonly exampleComments?: readonly string[];
  readonly commentedOut?: boolean;
};

export type FeatureSurfaceSpec = {
  readonly spendsTokens: string;
  readonly summary: string;
};

export type EnvExampleSection = {
  readonly heading: string;
  readonly introComments?: readonly string[];
  readonly keys: readonly AnyEnvKey[];
};

const BOOLEAN_VALUES = [false, true] as const;

export const ENV_SURFACES: Readonly<Record<EnvKey, EnvSurfaceSpec>> = {
  PORT: {
    label: "HTTP port",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PORT },
    docDefaultOverride: `\`${String(DEFAULT_PORT)}\` (7224 in Compose)`,
    notes:
      "Process default is `3000`. Production Compose and `.env.example` pin web to `7224`. Maintainer-local Compose publishes web `7224` and worker `7225`.",
    exampleValue: "7224",
    exampleComments: [
      "Maintainer-local Compose (docker-compose.dev.yml) sets web 7224 and worker 7225.",
      "Production Compose pins web to 7224. Bare `node --env-file-if-exists=.env src/index.ts` without PORT is 3000.",
      "Do not copy PORT=7224 onto two host terminals. Give each role its own port.",
    ],
  },
  ROLE: {
    label: "Process role",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_ROLE },
    allowedValues: ROLE_VALUES,
    notes: "`web` or `worker`",
    exampleComments: [
      "web: /health + /ready + /webhooks (enqueue only).",
      "worker: ack, ci-projection, review, ask, description, verification,",
      "retention.",
      "Primary local start is docker-compose.dev.yml (includes a Cloudflare quick tunnel).",
      "See README Local development.",
    ],
  },
  GITHUB_APP_ID: {
    label: "GitHub App ID",
    docSection: "required",
    defaultSpec: { kind: "required" },
    notes: "required",
    exampleValue: "123456",
  },
  GITHUB_APP_PRIVATE_KEY: {
    label: "App private key",
    docSection: "required",
    defaultSpec: { kind: "required" },
    notes: "required PEM",
    exampleValue: '"-----BEGIN RSA PRIVATE KEY-----\\n...\\n-----END RSA PRIVATE KEY-----"',
    exampleComments: [
      "Real PEM required. This placeholder fails crypto.createPrivateKey() and both roles exit.",
      "Compose env_file is line-oriented. Use one-line `\\n` or base64. A literal PEM block often breaks.",
    ],
  },
  WEBHOOK_SECRET: {
    label: "Webhook HMAC secret",
    docSection: "required",
    defaultSpec: { kind: "required" },
    notes: "required",
    exampleValue: "replace-with-a-strong-secret",
  },
  DATABASE_URL: {
    label: "Postgres URL",
    docSection: "required",
    defaultSpec: { kind: "required" },
    notes:
      "required. Host integration tests use `postgres://pr_agent:pr_agent@localhost:5432/pr_agent`. `docker-compose.dev.yml` publishes that port. Production Compose does not, and rewrites app containers to hostname `postgres`.",
    exampleValue: "postgres://pr_agent:pr_agent@localhost:5432/pr_agent",
    exampleComments: [
      "Host integration tests. docker-compose.dev.yml publishes 127.0.0.1:5432.",
      "Production Compose does not publish Postgres. It rewrites web/worker to @postgres:5432.",
      "Default password is for local use. Change it on a reachable host.",
      "Compose also reads POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD (not loadConfig keys).",
      "The production overlay requires those three plus a DATABASE_URL that uses hostname postgres.",
    ],
  },
  FEATURE_REVIEW: {
    label: "Review",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_REVIEW },
    allowedValues: REVIEW_FEATURE_MODES,
    notes: "",
    exampleComments: [
      "Describe and verification: off = disabled entirely,",
      "manual = slash command only, auto = slash command + automatic trigger.",
      "FEATURE_ASK accepts only off | manual. auto crashes startup.",
      "FEATURE_REVIEW accepts manual | auto | approval. off crashes startup.",
      "approval reviews trusted PRs on open; untrusted forks wait for maintainer approval.",
      "Trusted fork associations: OWNER, MEMBER, and COLLABORATOR.",
      "A past contributor on a fork waits for a pull request approval or /review.",
      "Missing association or a deleted fork is untrusted. Already-open PRs need /review.",
    ],
  },
  FEATURE_REVIEW_CADENCE: {
    label: "Review cadence",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_REVIEW_CADENCE },
    allowedValues: REVIEW_CADENCE_MODES,
    notes: "",
    exampleComments: [
      "FEATURE_REVIEW_CADENCE accepts once | every_push. Default once.",
      "every_push with FEATURE_REVIEW=manual crashes startup.",
    ],
  },
  FEATURE_DESCRIBE: {
    label: "Description",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_DESCRIBE },
    allowedValues: DESCRIBE_FEATURE_MODES,
    notes: "",
  },
  FEATURE_VERIFICATION: {
    label: "Verification",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_VERIFICATION },
    allowedValues: VERIFICATION_FEATURE_MODES,
    notes: "",
    exampleComments: ["auto spends tokens on synchronize pushes with open findings"],
  },
  FEATURE_ASK: {
    label: "Ask",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_ASK },
    allowedValues: COMMAND_FEATURE_MODES,
    notes: "",
  },
  FEATURE_REVIEW_LABELS: {
    label: "Review labels",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_REVIEW_LABELS },
    allowedValues: REVIEW_LABELS_MODES,
    notes: "",
  },
  FEATURE_COMMIT_STATUS: {
    label: "Commit status",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_COMMIT_STATUS },
    allowedValues: BOOLEAN_VALUES,
    notes: "",
  },
  FEATURE_TITLE_REWRITE: {
    label: "Title rewrite",
    docSection: "features",
    defaultSpec: { kind: "value", value: DEFAULT_FEATURE_TITLE_REWRITE },
    allowedValues: BOOLEAN_VALUES,
    notes: "",
  },
  PI_PROVIDER: {
    label: "General LLM provider",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_PROVIDER },
    notes:
      "Primary model provider for Specialist, Ask, Description, Verification, and CI-summary sessions (built-in slug or `models.json` key)",
  },
  PI_MODEL: {
    label: "General LLM model",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_MODEL },
    notes: "Primary model id for general sessions",
  },
  PI_ORCHESTRATOR_PROVIDER: {
    label: "Orchestrator provider",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_ORCHESTRATOR_PROVIDER },
    docDefaultOverride: "empty",
    notes: "Optional override for Review orchestrator sessions; empty inherits `PI_PROVIDER`",
    exampleComments: [
      "Optional Review orchestrator overrides (empty inherits PI_PROVIDER / PI_MODEL)",
    ],
  },
  PI_ORCHESTRATOR_MODEL: {
    label: "Orchestrator model",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_ORCHESTRATOR_MODEL },
    docDefaultOverride: "empty",
    notes: "Optional override for Review orchestrator sessions; empty inherits `PI_MODEL`",
  },
  PI_FALLBACK_PROVIDER: {
    label: "Fallback provider",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_FALLBACK_PROVIDER },
    docDefaultOverride: "empty",
    notes:
      "Optional shared fallback provider; must be set with `PI_FALLBACK_MODEL`. Retry escalation runs attempt 2 and later on the fallback model for retryable failures only (terminal provider billing and authentication errors fail fast without fallback)",
    exampleComments: [
      "Optional shared fallback (both required to enable; availability failures only)",
    ],
  },
  PI_FALLBACK_MODEL: {
    label: "Fallback model",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_FALLBACK_MODEL },
    docDefaultOverride: "empty",
    notes:
      "Optional shared fallback model; empty disables fallback. When configured, retry escalation uses it from the second attempt onward",
  },
  PI_THINKING_CEILING: {
    label: "Thinking ceiling",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_THINKING_CEILING },
    allowedValues: PI_THINKING_CEILINGS,
    notes:
      "Max thinking level for phase-aware thinking (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`). Recon, specialist, judgment, and ask turns ask for `medium`; other phases ask for `low`. On `anthropic-messages`, one review orchestrator session holds the highest level of its phases, because a mid-session effort change rewrites the prompt cache",
    exampleComments: ["Max thinking level for phase-aware thinking"],
  },
  PI_PROVIDER_RETRY_MAX: {
    label: "Provider transport retries",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_PROVIDER_RETRY_MAX },
    notes:
      "Extra transport attempts per provider request on retryable 429/5xx/network failures (never 401/402/403 or confirmed billing exhaustion); `0` disables provider transport retry, not Core turn retry after a retryable assistant error (`SESSION_TURN_RETRY_MAX`)",
    exampleComments: [
      "Extra transport attempts per provider request on retryable 429/5xx/network failures; 0 disables transport retry",
    ],
  },
  PI_PROVIDER_MAX_RETRY_DELAY_MS: {
    label: "Provider retry delay cap",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_PI_PROVIDER_MAX_RETRY_DELAY_MS },
    notes:
      "Bounds a provider-requested retry delay (e.g. `Retry-After`); must be strictly less than `PROVIDER_PROMPT_TIMEOUT_MS` (fail-fast at startup)",
    exampleComments: [
      "Cap (ms) on a provider-requested retry delay (e.g. Retry-After); must be less than PROVIDER_PROMPT_TIMEOUT_MS",
    ],
  },
  AGENT_EVENTS_ENABLED: {
    label: "Agent events enabled",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_AGENT_EVENTS_ENABLED },
    allowedValues: BOOLEAN_VALUES,
    notes:
      "Persist metadata-only agent lifecycle and decision/publish events to `agent_events`; fail-soft when disabled or on writer errors. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.",
    exampleComments: [
      "Local metadata audit only; PostHog is independently enabled by its token.",
      "Only true/false; empty uses default. Legacy 1/yes/TRUE crash startup.",
    ],
  },
  AGENT_EVENTS_RETENTION_SECONDS: {
    label: "Agent events retention",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_AGENT_EVENTS_RETENTION_SECONDS },
    notes:
      "TTL delete for `agent_events` and `agent_feedback` by `recorded_at` (30d, same as work retention). `0` keeps rows forever. Work-item deletion still sets `work_item_id` null.",
    exampleComments: [
      "TTL delete for agent_events rows by recorded_at. Default matches work retention (30d). 0 keeps rows forever.",
    ],
  },
  MODELS_JSON_PATH: {
    label: "Models catalog path",
    docSection: "required",
    defaultSpec: { kind: "empty" },
    notes:
      "optional absolute/relative path to Pi `models.json`; when empty, looks for `models.json` at `process.cwd()` (Docker: `/app/models.json`)",
    exampleComments: [
      "Optional Pi models.json catalog path (default: ./models.json under process cwd; Docker: /app/models.json)",
    ],
  },
  PROVIDER_PROMPT_TIMEOUT_MS: {
    label: "Provider prompt timeout",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_PROVIDER_PROMPT_TIMEOUT_MS },
    notes: "inactivity cap: abort if no provider activity this long",
    exampleComments: [
      "Inactivity cap (ms) for a provider prompt: abort + fail the run only if the provider streams no",
      "activity (message/tool/turn events) for this long. Bounds hangs without capping large reviews.",
    ],
  },
  REVIEW_SPECIALIST_TIMEOUT_MS: {
    label: "Specialist timeout",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_REVIEW_SPECIALIST_TIMEOUT_MS },
    notes:
      "total wall-clock budget for one specialist, including jitter, retries, and validation repair",
    exampleComments: [
      "Total wall-clock budget (ms) for one specialist across jitter, retries, and repair rounds.",
    ],
  },
  REVIEW_TESTS_EVIDENCE: {
    label: "Tests evidence gate",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_REVIEW_TESTS_EVIDENCE },
    allowedValues: BOOLEAN_VALUES,
    notes:
      "When `true`, a tests coverage gap must name paths that specialist opened in this run's evidence ledger. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup. Not a `FEATURE_*` mode.",
    exampleComments: [
      "When true, a tests coverage gap must name read paths that have a content read",
      "in this run's evidence ledger. Path checks still apply when this is false.",
      "Only true/false; empty defaults to false. Not a FEATURE_* mode.",
    ],
  },
  REVIEW_CHECK_FAIL_SEVERITY: {
    label: "Review check fail severity",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_REVIEW_CHECK_FAIL_SEVERITY },
    allowedValues: REVIEW_CHECK_FAIL_SEVERITIES,
    notes:
      "Open findings at this severity or stricter fail the `PR Agent Review` check (`P0`, `P1`, `P2`, `P3`). `P3` fails only when set to `P3`. Empty fails startup with `config.invalid_enum`. Not a `FEATURE_*` mode.",
    exampleComments: [
      "Open findings at this severity or stricter fail the PR Agent Review check.",
      "Allowed: P0, P1, P2, P3. Default P2. P3 fails only when this is P3.",
      "Empty is invalid. Not a FEATURE_* mode.",
    ],
  },
  SLASH_ALLOWED_ASSOCIATIONS: {
    label: "Slash command allowlist",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_SLASH_ALLOWED_ASSOCIATIONS },
    allowedValues: GITHUB_AUTHOR_ASSOCIATIONS,
    notes:
      "comma-separated GitHub comment author associations allowed to run slash commands; valid values: `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`, `NONE`, `MANNEQUIN`; set `*` to allow all",
    exampleComments: [
      "GitHub comment author associations allowed to run slash commands. Use * to allow all.",
      "CONTRIBUTOR and NONE get webhook 200 and no reply. /help looks dead for those accounts.",
    ],
  },
  MAINTAINER_DECISION_ASSOCIATIONS: {
    label: "Maintainer decision allowlist",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_MAINTAINER_DECISION_ASSOCIATIONS },
    allowedValues: GITHUB_AUTHOR_ASSOCIATIONS,
    notes:
      "comma-separated GitHub author associations whose non-bot inline replies may support a dismissal; missing user or association metadata fails closed; `*` is not allowed",
    exampleComments: [
      "Associations whose non-bot inline replies may support a dismissed finding. Wildcard is not allowed.",
    ],
  },
  REVIEW_CONCURRENCY: {
    label: "Review worker concurrency",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_REVIEW_CONCURRENCY },
    notes: "pg-boss review queue workers",
  },
  ASK_CONCURRENCY: {
    label: "Ask worker concurrency",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_CONCURRENCY },
    notes:
      "pg-boss ask queue workers; worker parallelism only. same-mention deduplication across replicas comes from ask intake, not this knob",
  },
  ASK_ACTOR_MAX_OUTSTANDING: {
    label: "Ask actor outstanding",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_ACTOR_MAX_OUTSTANDING },
    notes: "maximum queued or running asks for one actor in one installation",
    exampleComments: [
      "Durable ask admission. Outstanding limits apply at actor, repository, and installation scope.",
    ],
  },
  ASK_REPOSITORY_MAX_OUTSTANDING: {
    label: "Ask repository outstanding",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING },
    notes: "maximum queued or running asks for one repository",
  },
  ASK_INSTALLATION_MAX_OUTSTANDING: {
    label: "Ask installation outstanding",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING },
    notes: "maximum queued or running asks across one installation",
  },
  ASK_ACTOR_BURST: {
    label: "Ask actor burst",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_ACTOR_BURST },
    notes: "token-bucket burst capacity for one actor",
    exampleComments: ["Token-bucket burst capacity and seconds per refill token."],
  },
  ASK_REPOSITORY_BURST: {
    label: "Ask repository burst",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_REPOSITORY_BURST },
    notes: "token-bucket burst capacity for one repository",
  },
  ASK_INSTALLATION_BURST: {
    label: "Ask installation burst",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_INSTALLATION_BURST },
    notes: "token-bucket burst capacity for one installation",
  },
  ASK_ACTOR_REFILL_SECONDS: {
    label: "Ask actor refill",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_ACTOR_REFILL_SECONDS },
    notes: "seconds per actor token",
  },
  ASK_REPOSITORY_REFILL_SECONDS: {
    label: "Ask repository refill",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_REPOSITORY_REFILL_SECONDS },
    notes: "seconds per repository token",
  },
  ASK_INSTALLATION_REFILL_SECONDS: {
    label: "Ask installation refill",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_INSTALLATION_REFILL_SECONDS },
    notes: "seconds per installation token",
  },
  ASK_PROVIDER_BUDGET_TOKENS: {
    label: "Ask provider budget",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_PROVIDER_BUDGET_TOKENS },
    notes:
      "installation-wide token budget per window; counts each distinct ask computation once; `0` disables this check",
    exampleComments: ["Zero disables the installation-wide provider token budget."],
  },
  ASK_PROVIDER_BUDGET_WINDOW_SECONDS: {
    label: "Ask provider window",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS },
    notes:
      "provider budget window in seconds; the window rolls on wall-clock time even while reservations are outstanding",
  },
  ASK_PROVIDER_RESERVATION_TOKENS: {
    label: "Ask provider reservation",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS },
    notes:
      "per-ask reservation when the provider does not report usage; must not exceed an enabled provider budget",
    exampleComments: [
      "Unknown provider usage consumes this reservation until the budget window resets.",
    ],
  },
  DESCRIPTION_CONCURRENCY: {
    label: "Description concurrency",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_DESCRIPTION_CONCURRENCY },
    notes: "pg-boss description queue workers",
  },
  VERIFICATION_CONCURRENCY: {
    label: "Verification concurrency",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_VERIFICATION_CONCURRENCY },
    notes: "pg-boss verification queue workers",
  },
  ACK_CONCURRENCY: {
    label: "Ack worker concurrency",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_ACK_CONCURRENCY },
    notes: "reactions + progress stub; also `agent-work-ci-projection`",
  },
  INSTALLATION_GROUP_CONCURRENCY: {
    label: "Installation group cap",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_INSTALLATION_GROUP_CONCURRENCY },
    notes: "pg-boss group policy",
  },
  QUEUE_RETRY_LIMIT: {
    label: "Queue retry limit",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_RETRY_LIMIT },
    notes:
      "pg-boss job retries per delivery; each work item admits at most `QUEUE_RETRY_LIMIT + 1` fresh work attempts, including substantive resumes; lifecycle claims and hops are free",
  },
  QUEUE_RETRY_DELAY_SECONDS: {
    label: "Queue retry delay",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_RETRY_DELAY_SECONDS },
    notes: "",
  },
  QUEUE_RETRY_DELAY_MAX_SECONDS: {
    label: "Queue retry delay max",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_RETRY_DELAY_MAX_SECONDS },
    notes: "",
  },
  QUEUE_EXPIRE_IN_SECONDS: {
    label: "Job expire",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_EXPIRE_IN_SECONDS },
    notes: "",
  },
  QUEUE_HEARTBEAT_SECONDS: {
    label: "Job heartbeat",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_HEARTBEAT_SECONDS },
    notes: "min 10",
  },
  QUEUE_POLLING_INTERVAL_SECONDS: {
    label: "Queue polling interval",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_POLLING_INTERVAL_SECONDS },
    notes:
      "pg-boss ordinary poll and LISTEN/NOTIFY backstop interval in seconds; deferred, retried, and backlog delivery still polls at this interval; min 0.5",
  },
  QUEUE_RETENTION_SECONDS: {
    label: "Job retention",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_RETENTION_SECONDS },
    notes: "",
  },
  QUEUE_DELETE_AFTER_SECONDS: {
    label: "Job delete after",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_QUEUE_DELETE_AFTER_SECONDS },
    notes: "",
  },
  SHUTDOWN_DRAIN_TIMEOUT_SECONDS: {
    label: "Shutdown drain budget",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS },
    notes:
      "graceful pg-boss stop wait (s) on SIGTERM/SIGINT, then handlers settle and durable work dispatches get one more `SHUTDOWN_SETTLE_TIMEOUT_MS` window before the pool closes",
    exampleComments: [
      "Graceful drain budget (s) for in-flight jobs on SIGTERM/SIGINT before pg-boss closes.",
      "After that drain, analytics flushes and handlers settle (5s each). Compose stop_grace_period is 40s.",
    ],
  },
  WEBHOOK_EVENTS_RETENTION_SECONDS: {
    label: "Webhook event retention",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_WEBHOOK_EVENTS_RETENTION_SECONDS },
    notes:
      "delete aged webhook_events and their replay rows, plus duplicate-arrival metadata by its own received_at (30d); disabled scheduled retention leaves evidence unpurged",
  },
  PR_ACTOR_LEASE_TTL_SECONDS: {
    label: "PR actor lease TTL",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_PR_ACTOR_LEASE_TTL_SECONDS },
    notes: "lease validity window; a crashed holder's lease becomes stealable after this",
    exampleComments: [
      "PR actor lease: one active run per PR per work type (see docs/agent-work-ops.md).",
    ],
  },
  PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS: {
    label: "PR actor lease renewal",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS },
    notes:
      "holder renewal cadence; must be less than `PR_ACTOR_LEASE_TTL_SECONDS` (startup validation)",
    exampleComments: [
      "Must stay well below the TTL so a live holder renews before the lease lapses.",
    ],
  },
  AGENT_WORK_RETENTION_SECONDS: {
    label: "Agent work retention",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_AGENT_WORK_RETENTION_SECONDS },
    notes:
      "delete terminal agent_work_items older than this; also bounds same-mention ask deduplication, since the retained ask row is the join evidence",
  },
  RETENTION_CRON: {
    label: "Retention schedule",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_RETENTION_CRON },
    notes: "cron for the worker cleanup sweep",
    exampleComments: [
      "Cron (server local time) for the sweep; set RETENTION_ENABLED=false to disable",
      "Only true/false; empty uses default. Legacy 1/yes/TRUE crash startup.",
    ],
  },
  RETENTION_ENABLED: {
    label: "Retention enabled",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_RETENTION_ENABLED },
    allowedValues: BOOLEAN_VALUES,
    notes:
      "toggle the scheduled cleanup sweep. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.",
  },
  LOG_LEVEL: {
    label: "Log level",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_LOG_LEVEL },
    allowedValues: LOG_LEVELS,
    notes: "",
    blankLineBefore: true,
  },
  LOG_PRETTY: {
    label: "Pretty logs",
    docSection: "tuning",
    defaultSpec: { kind: "conditional", docText: "dev `true`, prod `false`" },
    allowedValues: BOOLEAN_VALUES,
    notes: "Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.",
    exampleValue: "true",
    exampleComments: [
      "Pretty-print logs (default false in production, true in development). Only true/false; empty uses default.",
      "Laptop default. On a public host set false or drop the line so NODE_ENV=production stays JSON.",
    ],
  },
  LOG_REDACT: {
    label: "Redact logs",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_LOG_REDACT },
    allowedValues: BOOLEAN_VALUES,
    notes:
      "gate PII pattern redaction (emails, phone numbers, credit cards, non-loopback IPv4 addresses, and IBANs) across `evlog`, PostHog events, exceptions, and logs, and PostHog AI traces; secret-shaped substrings are always scrubbed and `agent_events` uses field allowlisting. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.",
    exampleComments: [
      "Redact secret-shaped substrings from logs (default true). Only true/false; empty uses default.",
    ],
  },
  POSTHOG_PROJECT_TOKEN: {
    label: "PostHog token",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_POSTHOG_PROJECT_TOKEN },
    docDefaultOverride: "empty",
    notes:
      "optional analytics, worker AI traces, and web and worker logs; empty token sends nothing and opens no trace client. Product events stay metadata. AI traces include credential-redacted repository text. Logs are the redacted lines the host prints. Failed sink construction restores a no-op sink. OSS installs need no PostHog setup.",
    exampleComments: [
      "Empty token disables events, AI traces, and log shipping; empty host uses https://us.i.posthog.com",
    ],
  },
  POSTHOG_HOST: {
    label: "PostHog host",
    docSection: "required",
    defaultSpec: { kind: "value", value: DEFAULT_POSTHOG_HOST },
    docDefaultOverride: "empty",
    notes: "optional host override when token is set; empty uses `https://us.i.posthog.com`",
  },
  POSTHOG_CAPTURE_AI_CONTENT: {
    label: "Capture PostHog AI content",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_POSTHOG_CAPTURE_AI_CONTENT },
    allowedValues: BOOLEAN_VALUES,
    notes:
      "opt-in capture of prompt/completion content in PostHog AI traces (default `false`; metadata-only when false). Accepts only `true`/`false`.",
  },
  STRICT_ROLE_SECRETS: {
    label: "Strict role secrets",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_STRICT_ROLE_SECRETS },
    allowedValues: BOOLEAN_VALUES,
    notes:
      "fail startup when secrets belonging to the other process role are present in the environment (`false` scrubs unused role secrets at boot for single-`.env` compatibility; `true` fails fast).",
  },
  GIT_SANDBOX_MODE: {
    label: "Git sandbox mode",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: DEFAULT_GIT_SANDBOX_MODE },
    allowedValues: GIT_SANDBOX_MODES,
    notes: "controls OS-level sandboxing for local git subprocesses (`auto`, `strict`, or `off`).",
  },
  WORKER_HEALTH_HOST: {
    label: "Worker health bind host",
    docSection: "tuning",
    defaultSpec: { kind: "value", value: WORKER_HEALTH_DEFAULT_HOST },
    notes:
      "bind address for the worker `/ready` and `/health` listener (default `127.0.0.1`; set `0.0.0.0` only behind a private dev proxy).",
  },
};

export const EXTERNAL_ENV_SURFACES: Readonly<Record<ExternalEnvKey, ExternalEnvSurfaceSpec>> = {
  OPENAI_API_KEY: {
    purpose: "OpenAI provider",
    exampleValue: "",
    exampleComments: [
      "Optional at boot. Empty still starts web and worker. Reviews fail later without a key.",
    ],
  },
  ANTHROPIC_API_KEY: {
    purpose: "Anthropic provider",
    exampleValue: "",
    commentedOut: true,
  },
  GOOGLE_GENERATIVE_AI_API_KEY: {
    purpose:
      "Google provider. If empty, pi-ai also reads `GEMINI_API_KEY` from the process environment. Either name works.",
    exampleValue: "",
    commentedOut: true,
  },
};

export const FEATURE_SURFACES: Readonly<Record<FeatureEnvKey, FeatureSurfaceSpec>> = {
  FEATURE_REVIEW: {
    spendsTokens: "yes",
    summary:
      "Orchestrated review. `auto` reviews on open. `approval` reviews trusted opens and holds untrusted forks until a maintainer approves. `/review` works in every mode on open pull requests.",
  },
  FEATURE_REVIEW_CADENCE: {
    spendsTokens: "yes, when `every_push`",
    summary:
      "`once` reviews an admitted open and replaces an active automatic review on a later push. `every_push` also starts a review for each later push to an open admitted pull request. `every_push` with `FEATURE_REVIEW=manual` crashes startup.",
  },
  FEATURE_DESCRIBE: {
    spendsTokens: "yes",
    summary:
      "Pull request description. `auto` runs when a pull request opens for a trusted author. `/describe` runs it again on demand.",
  },
  FEATURE_VERIFICATION: {
    spendsTokens: "yes",
    summary:
      "Re-checks open or unreceipted findings on a push from a trusted author, on any non-self inline review-thread reply (human or bot), on `pull_request_review_thread` resolve/unresolve, or on `/verify`. Triggers coalesce into one queued run (rate-capped per PR window). A trigger during a running verification queues one follow-up. Externally resolved threads without a PR Agent receipt stay in the inventory and are verified against code. Refreshes standing review, check run, commit status, and summary banner together. `off` cancels work already queued when the worker picks it up.",
  },
  FEATURE_ASK: {
    spendsTokens: "yes",
    summary: "`/ask` and a mention of the App bot.",
  },
  FEATURE_REVIEW_LABELS: {
    spendsTokens: "no",
    summary:
      "Size and security labels. `off` still syncs `Category: bug`, `security`, `performance`, or `style` when a finding has a category or a managed category label already exists.",
  },
  FEATURE_COMMIT_STATUS: {
    spendsTokens: "no",
    summary:
      "Posts `pr-agent/review` on the pull request head. `pending` when admitted review work starts, even if Checks access is missing. `success` or `failure` from published findings. `error` on cancel, supersede, a stale head, a crash, an unpublished review, a published `neutral` when the finding inventory is incomplete and nothing known blocks, or partial coverage, unless a known open or unreceipted resolved finding is already at or above `REVIEW_CHECK_FAIL_SEVERITY`. Then the status is `failure`.",
  },
  FEATURE_TITLE_REWRITE: {
    spendsTokens: "no",
    summary:
      "Applies to every description publish, including the default run on open, not only `/describe`. Rewrites the title as an imperative sentence, with no type prefix, no trailing period, and at most 60 characters. Set `false` to keep the existing title.",
  },
};

export const CONFIGURATION_FEATURE_ORDER: readonly FeatureEnvKey[] = [
  ENV.FEATURE_REVIEW,
  ENV.FEATURE_REVIEW_CADENCE,
  ENV.FEATURE_DESCRIBE,
  ENV.FEATURE_VERIFICATION,
  ENV.FEATURE_ASK,
  ENV.FEATURE_REVIEW_LABELS,
  ENV.FEATURE_COMMIT_STATUS,
  ENV.FEATURE_TITLE_REWRITE,
];

export const CONFIGURATION_REQUIRED_ORDER: readonly EnvKey[] = [
  ENV.PORT,
  ENV.ROLE,
  ENV.GITHUB_APP_ID,
  ENV.GITHUB_APP_PRIVATE_KEY,
  ENV.WEBHOOK_SECRET,
  ENV.DATABASE_URL,
  ENV.PI_PROVIDER,
  ENV.PI_MODEL,
  ENV.PI_ORCHESTRATOR_PROVIDER,
  ENV.PI_ORCHESTRATOR_MODEL,
  ENV.PI_FALLBACK_PROVIDER,
  ENV.PI_FALLBACK_MODEL,
  ENV.PI_THINKING_CEILING,
  ENV.PI_PROVIDER_RETRY_MAX,
  ENV.PI_PROVIDER_MAX_RETRY_DELAY_MS,
  ENV.AGENT_EVENTS_ENABLED,
  ENV.AGENT_EVENTS_RETENTION_SECONDS,
  ENV.MODELS_JSON_PATH,
  ENV.POSTHOG_PROJECT_TOKEN,
  ENV.POSTHOG_HOST,
];

export const CONFIGURATION_TUNING_ORDER: readonly EnvKey[] = [
  ENV.PROVIDER_PROMPT_TIMEOUT_MS,
  ENV.REVIEW_SPECIALIST_TIMEOUT_MS,
  ENV.REVIEW_TESTS_EVIDENCE,
  ENV.REVIEW_CHECK_FAIL_SEVERITY,
  ENV.SLASH_ALLOWED_ASSOCIATIONS,
  ENV.MAINTAINER_DECISION_ASSOCIATIONS,
  ENV.REVIEW_CONCURRENCY,
  ENV.ASK_CONCURRENCY,
  ENV.ASK_ACTOR_MAX_OUTSTANDING,
  ENV.ASK_REPOSITORY_MAX_OUTSTANDING,
  ENV.ASK_INSTALLATION_MAX_OUTSTANDING,
  ENV.ASK_ACTOR_BURST,
  ENV.ASK_REPOSITORY_BURST,
  ENV.ASK_INSTALLATION_BURST,
  ENV.ASK_ACTOR_REFILL_SECONDS,
  ENV.ASK_REPOSITORY_REFILL_SECONDS,
  ENV.ASK_INSTALLATION_REFILL_SECONDS,
  ENV.ASK_PROVIDER_BUDGET_TOKENS,
  ENV.ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
  ENV.ASK_PROVIDER_RESERVATION_TOKENS,
  ENV.DESCRIPTION_CONCURRENCY,
  ENV.VERIFICATION_CONCURRENCY,
  ENV.ACK_CONCURRENCY,
  ENV.INSTALLATION_GROUP_CONCURRENCY,
  ENV.QUEUE_RETRY_LIMIT,
  ENV.QUEUE_RETRY_DELAY_SECONDS,
  ENV.QUEUE_RETRY_DELAY_MAX_SECONDS,
  ENV.QUEUE_EXPIRE_IN_SECONDS,
  ENV.QUEUE_HEARTBEAT_SECONDS,
  ENV.QUEUE_POLLING_INTERVAL_SECONDS,
  ENV.QUEUE_RETENTION_SECONDS,
  ENV.QUEUE_DELETE_AFTER_SECONDS,
  ENV.SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
  ENV.WEBHOOK_EVENTS_RETENTION_SECONDS,
  ENV.PR_ACTOR_LEASE_TTL_SECONDS,
  ENV.PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS,
  ENV.AGENT_WORK_RETENTION_SECONDS,
  ENV.RETENTION_CRON,
  ENV.RETENTION_ENABLED,
  ENV.LOG_LEVEL,
  ENV.LOG_PRETTY,
  ENV.LOG_REDACT,
  ENV.POSTHOG_CAPTURE_AI_CONTENT,
  ENV.STRICT_ROLE_SECRETS,
  ENV.GIT_SANDBOX_MODE,
  ENV.WORKER_HEALTH_HOST,
];

export const EXTERNAL_ENV_ORDER: readonly ExternalEnvKey[] = [
  EXTERNAL_ENV.OPENAI_API_KEY,
  EXTERNAL_ENV.ANTHROPIC_API_KEY,
  EXTERNAL_ENV.GOOGLE_GENERATIVE_AI_API_KEY,
];

export const ENV_EXAMPLE_HEADER_LINES: readonly string[] = [
  "Generated by `npm run gen:surfaces` from `scripts/surfaceRegistry.ts`. Do not hand-edit.",
  "Example environment for `pr-agent`",
  "Full catalog: docs/configuration.md",
];

export const ENV_EXAMPLE_SECTIONS: readonly EnvExampleSection[] = [
  {
    heading: "HTTP / process role",
    keys: [ENV.PORT, ENV.ROLE],
  },
  {
    heading: "Features (the user-facing catalog: docs/features.md)",
    keys: [
      ENV.FEATURE_REVIEW,
      ENV.FEATURE_REVIEW_CADENCE,
      ENV.FEATURE_DESCRIBE,
      ENV.FEATURE_VERIFICATION,
      ENV.FEATURE_ASK,
      ENV.FEATURE_REVIEW_LABELS,
      ENV.FEATURE_COMMIT_STATUS,
      ENV.FEATURE_TITLE_REWRITE,
      ENV.LOG_LEVEL,
      ENV.LOG_PRETTY,
      ENV.LOG_REDACT,
    ],
  },
  {
    heading: "Postgres (required for durable agent work)",
    keys: [ENV.DATABASE_URL],
  },
  {
    heading: "GitHub App",
    keys: [ENV.GITHUB_APP_ID, ENV.GITHUB_APP_PRIVATE_KEY],
  },
  {
    heading: "Webhooks",
    keys: [ENV.WEBHOOK_SECRET],
  },
  {
    heading: "Model provider (Pi Core session)",
    keys: [
      ENV.PI_PROVIDER,
      ENV.PI_MODEL,
      ENV.PI_ORCHESTRATOR_PROVIDER,
      ENV.PI_ORCHESTRATOR_MODEL,
      ENV.PI_FALLBACK_PROVIDER,
      ENV.PI_FALLBACK_MODEL,
      ENV.PI_THINKING_CEILING,
      ENV.PI_PROVIDER_RETRY_MAX,
      ENV.PI_PROVIDER_MAX_RETRY_DELAY_MS,
      ENV.AGENT_EVENTS_ENABLED,
      ENV.AGENT_EVENTS_RETENTION_SECONDS,
      ENV.MODELS_JSON_PATH,
      ENV.PROVIDER_PROMPT_TIMEOUT_MS,
      ENV.REVIEW_SPECIALIST_TIMEOUT_MS,
      ENV.REVIEW_TESTS_EVIDENCE,
      ENV.REVIEW_CHECK_FAIL_SEVERITY,
    ],
  },
  {
    heading: "Worker concurrency (pg-boss localConcurrency; see src/agentWork/worker.ts)",
    keys: [
      ENV.REVIEW_CONCURRENCY,
      ENV.ASK_CONCURRENCY,
      ENV.ASK_ACTOR_MAX_OUTSTANDING,
      ENV.ASK_REPOSITORY_MAX_OUTSTANDING,
      ENV.ASK_INSTALLATION_MAX_OUTSTANDING,
      ENV.ASK_ACTOR_BURST,
      ENV.ASK_REPOSITORY_BURST,
      ENV.ASK_INSTALLATION_BURST,
      ENV.ASK_ACTOR_REFILL_SECONDS,
      ENV.ASK_REPOSITORY_REFILL_SECONDS,
      ENV.ASK_INSTALLATION_REFILL_SECONDS,
      ENV.ASK_PROVIDER_BUDGET_TOKENS,
      ENV.ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
      ENV.ASK_PROVIDER_RESERVATION_TOKENS,
      ENV.DESCRIPTION_CONCURRENCY,
      ENV.VERIFICATION_CONCURRENCY,
      ENV.ACK_CONCURRENCY,
      ENV.SLASH_ALLOWED_ASSOCIATIONS,
      ENV.MAINTAINER_DECISION_ASSOCIATIONS,
      ENV.INSTALLATION_GROUP_CONCURRENCY,
      ENV.PR_ACTOR_LEASE_TTL_SECONDS,
      ENV.PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS,
    ],
  },
  {
    heading: "pg-boss queue policy (see docs/agent-work-ops.md for recovery)",
    keys: [
      ENV.QUEUE_RETRY_LIMIT,
      ENV.QUEUE_RETRY_DELAY_SECONDS,
      ENV.QUEUE_RETRY_DELAY_MAX_SECONDS,
      ENV.QUEUE_EXPIRE_IN_SECONDS,
      ENV.QUEUE_HEARTBEAT_SECONDS,
      ENV.QUEUE_POLLING_INTERVAL_SECONDS,
      ENV.QUEUE_RETENTION_SECONDS,
      ENV.QUEUE_DELETE_AFTER_SECONDS,
      ENV.SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
    ],
  },
  {
    heading: "App table retention (worker runs a scheduled cleanup sweep)",
    keys: [
      ENV.WEBHOOK_EVENTS_RETENTION_SECONDS,
      ENV.AGENT_WORK_RETENTION_SECONDS,
      ENV.RETENTION_CRON,
      ENV.RETENTION_ENABLED,
    ],
  },
  {
    heading: "Security & sandboxing",
    keys: [ENV.STRICT_ROLE_SECRETS, ENV.GIT_SANDBOX_MODE, ENV.WORKER_HEALTH_HOST],
  },
  {
    heading: "PostHog (optional analytics)",
    keys: [ENV.POSTHOG_PROJECT_TOKEN, ENV.POSTHOG_HOST, ENV.POSTHOG_CAPTURE_AI_CONTENT],
  },
  {
    heading: "Model provider secrets (loaded by loadConfig(), never logged)",
    keys: [
      EXTERNAL_ENV.OPENAI_API_KEY,
      EXTERNAL_ENV.ANTHROPIC_API_KEY,
      EXTERNAL_ENV.GOOGLE_GENERATIVE_AI_API_KEY,
    ],
  },
];

export const ENV_EXAMPLE_FOOTER_SECTION = {
  heading: "Docker Compose",
  lines: [
    "Production Compose loads this file by default (`env_file: .env`).",
    "Maintainer-local Compose loads dev/mock.env (no PEM) unless you set:",
    "  PR_AGENT_ENV_FILE=/path/to/.env docker compose -f docker-compose.dev.yml up",
    "Queue health and recovery: docs/agent-work-ops.md",
  ],
} as const;

export function resolveEnvExampleValue(key: AnyEnvKey): string {
  if (key in EXTERNAL_ENV_SURFACES) {
    return EXTERNAL_ENV_SURFACES[key as ExternalEnvKey].exampleValue;
  }
  const spec = ENV_SURFACES[key as EnvKey];
  if (spec.exampleValue !== undefined) return spec.exampleValue;
  switch (spec.defaultSpec.kind) {
    case "value":
      return String(spec.defaultSpec.value);
    case "empty":
      return "";
    case "required":
    case "conditional":
      throw new Error(`ENV_SURFACES.${key} must define exampleValue`);
  }
  const _exhaustive: never = spec.defaultSpec;
  throw new Error(`Unhandled defaultSpec: ${String(_exhaustive)}`);
}

export function formatDocDefault(spec: EnvSurfaceSpec): string {
  if (spec.docDefaultOverride !== undefined) return spec.docDefaultOverride;
  switch (spec.defaultSpec.kind) {
    case "required":
      return "none";
    case "empty":
      return "empty";
    case "conditional":
      return spec.defaultSpec.docText;
    case "value":
      return `\`${String(spec.defaultSpec.value)}\``;
  }
  const _exhaustive: never = spec.defaultSpec;
  throw new Error(`Unhandled defaultSpec: ${String(_exhaustive)}`);
}

export const SITE_QUEUE_NAMES = [
  ACK_QUEUE,
  CI_PROJECTION_QUEUE,
  REVIEW_QUEUE,
  ASK_QUEUE,
  DESCRIPTION_QUEUE,
  VERIFICATION_QUEUE,
  RETENTION_QUEUE,
].map((queue) => queue.replace(/^agent-work-/, ""));

export type SiteGeneratedFeatureEntry = {
  readonly key: FeatureEnvKey;
  readonly label: string;
  readonly values: readonly string[];
  readonly defaultValue: string;
};

export type SiteGeneratedRegistry = {
  readonly features: readonly SiteGeneratedFeatureEntry[];
  readonly defaults: {
    readonly piProvider: string;
    readonly piModel: string;
    readonly slashAllowedAssociations: string;
    readonly reviewCheckFailSeverity: string;
    readonly logRedact: boolean;
    readonly composePort: string;
    readonly queueRetentionDays: number;
    readonly queueDeleteAfterDays: number;
    readonly webhookEventsRetentionDays: number;
    readonly agentEventsRetentionDays: number;
  };
  readonly externalProviderKeys: readonly ExternalEnvKey[];
  readonly queues: readonly string[];
  readonly runtime: {
    readonly nodeRange: string;
    readonly npmRange: string;
    readonly pinnedNodeVersion: string;
    readonly siteBunVersion: string;
    readonly minReleaseAgeExclusions: readonly string[];
  };
};

export function buildSiteRegistryProjection(rootDir: string): SiteGeneratedRegistry {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")) as {
    engines?: { node?: string };
    devEngines?: { packageManager?: { version?: string } };
  };
  const sitePkg = JSON.parse(
    fs.readFileSync(path.join(rootDir, "site", "package.json"), "utf8"),
  ) as {
    packageManager?: string;
  };
  const pinnedNodeVersion = fs.readFileSync(path.join(rootDir, ".node-version"), "utf8").trim();
  const npmrc = fs.readFileSync(path.join(rootDir, ".npmrc"), "utf8");
  const minReleaseAgeExclusions = npmrc
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("min-release-age-exclude[]="))
    .map((line) => line.slice("min-release-age-exclude[]=".length));

  const nodeRange = rootPkg.engines?.node;
  const npmRange = rootPkg.devEngines?.packageManager?.version;
  const sitePackageManager = sitePkg.packageManager ?? "";
  const siteBunVersion = sitePackageManager.startsWith("bun@")
    ? sitePackageManager.slice("bun@".length)
    : "";

  if (!nodeRange || !npmRange || !pinnedNodeVersion || !siteBunVersion) {
    throw new Error(
      "Missing required runtime manifest metadata for site/lib/generatedRegistry.json",
    );
  }

  const features: SiteGeneratedFeatureEntry[] = CONFIGURATION_FEATURE_ORDER.map((key) => {
    const spec = ENV_SURFACES[key];
    if (spec.defaultSpec.kind !== "value") {
      throw new Error(`Feature ${key} must have a literal defaultSpec`);
    }
    return {
      key,
      label: spec.label,
      values: (spec.allowedValues ?? []).map((value) => String(value)),
      defaultValue: String(spec.defaultSpec.value),
    };
  });

  return {
    features,
    defaults: {
      piProvider: DEFAULT_PI_PROVIDER,
      piModel: DEFAULT_PI_MODEL,
      slashAllowedAssociations: DEFAULT_SLASH_ALLOWED_ASSOCIATIONS,
      reviewCheckFailSeverity: DEFAULT_REVIEW_CHECK_FAIL_SEVERITY,
      logRedact: DEFAULT_LOG_REDACT,
      composePort: resolveEnvExampleValue(ENV.PORT),
      queueRetentionDays: DEFAULT_QUEUE_RETENTION_SECONDS / 86_400,
      queueDeleteAfterDays: DEFAULT_QUEUE_DELETE_AFTER_SECONDS / 86_400,
      webhookEventsRetentionDays: DEFAULT_WEBHOOK_EVENTS_RETENTION_SECONDS / 86_400,
      agentEventsRetentionDays: DEFAULT_AGENT_EVENTS_RETENTION_SECONDS / 86_400,
    },
    externalProviderKeys: [...EXTERNAL_ENV_ORDER],
    queues: [...SITE_QUEUE_NAMES],
    runtime: {
      nodeRange,
      npmRange,
      pinnedNodeVersion,
      siteBunVersion,
      minReleaseAgeExclusions,
    },
  };
}
