# Configuration

Change a setting in `.env`, then recreate the web and worker containers so they read it. The nine `FEATURE_*` switches are listed below, and what they do is in [features.md](features.md). What the running app does is in [operations.md](operations.md).

A name in the tables below is an environment variable when the Env var column names it. A compiled value is not an environment variable. You do not set it in `.env`. Those tables are for someone reading the code. Environment variable defaults live in `src/settings/envKeys.ts` and `src/settings/constants.ts`, read by `src/settings/config.ts`. `LOG_PRETTY` defaults to true when `NODE_ENV` is not `production`. The env-var tables below are generated from `scripts/surfaceRegistry.ts` by `npm run gen:surfaces`.

The files to edit when you add a setting are in [Development](development.md#add-a-setting).

## Feature switches

<!-- GENERATED:configuration-features:start -->

| Name           | Env var                  | Default    | Values                         |
| -------------- | ------------------------ | ---------- | ------------------------------ |
| Review         | `FEATURE_REVIEW`         | `approval` | `manual`, `auto`, `approval`   |
| Review cadence | `FEATURE_REVIEW_CADENCE` | `once`     | `once`, `every_push`           |
| Description    | `FEATURE_DESCRIBE`       | `auto`     | `off`, `manual`, `auto`        |
| Verification   | `FEATURE_VERIFICATION`   | `auto`     | `off`, `manual`, `auto`        |
| Ask            | `FEATURE_ASK`            | `manual`   | `off`, `manual`                |
| Review labels  | `FEATURE_REVIEW_LABELS`  | `size`     | `off`, `size`, `size+security` |
| Commit status  | `FEATURE_COMMIT_STATUS`  | `false`    | `false`, `true`                |
| Title rewrite  | `FEATURE_TITLE_REWRITE`  | `true`     | `false`, `true`                |

<!-- GENERATED:configuration-features:end -->

## Required settings

<!-- GENERATED:configuration-required:start -->

| Name                       | Env var                          | Default                  | Notes                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP port                  | `PORT`                           | `3000` (7224 in Compose) | Process default is `3000`. Production Compose and `.env.example` pin web to `7224`. Maintainer-local Compose publishes web `7224` and worker `7225`.                                                                                                                                                                                                      |
| Process role               | `ROLE`                           | `web`                    | `web` or `worker`                                                                                                                                                                                                                                                                                                                                         |
| GitHub App ID              | `GITHUB_APP_ID`                  | none                     | required                                                                                                                                                                                                                                                                                                                                                  |
| App private key            | `GITHUB_APP_PRIVATE_KEY`         | none                     | required PEM                                                                                                                                                                                                                                                                                                                                              |
| Webhook HMAC secret        | `WEBHOOK_SECRET`                 | none                     | required                                                                                                                                                                                                                                                                                                                                                  |
| Postgres URL               | `DATABASE_URL`                   | none                     | required. Host integration tests use `postgres://pr_agent:pr_agent@localhost:5432/pr_agent`. `docker-compose.dev.yml` publishes that port. Production Compose does not, and rewrites app containers to hostname `postgres`.                                                                                                                               |
| General LLM provider       | `PI_PROVIDER`                    | `openai`                 | Primary model provider for Specialist, Ask, Description, Verification, and CI-summary sessions (built-in slug or `models.json` key)                                                                                                                                                                                                                       |
| General LLM model          | `PI_MODEL`                       | `gpt-4o-mini`            | Primary model id for general sessions                                                                                                                                                                                                                                                                                                                     |
| Orchestrator provider      | `PI_ORCHESTRATOR_PROVIDER`       | empty                    | Optional override for Review orchestrator sessions; empty inherits `PI_PROVIDER`                                                                                                                                                                                                                                                                          |
| Orchestrator model         | `PI_ORCHESTRATOR_MODEL`          | empty                    | Optional override for Review orchestrator sessions; empty inherits `PI_MODEL`                                                                                                                                                                                                                                                                             |
| Fallback provider          | `PI_FALLBACK_PROVIDER`           | empty                    | Optional shared fallback provider; must be set with `PI_FALLBACK_MODEL`. Retry escalation runs attempt 2 and later on the fallback model                                                                                                                                                                                                                  |
| Fallback model             | `PI_FALLBACK_MODEL`              | empty                    | Optional shared fallback model; empty disables fallback. When configured, retry escalation uses it from the second attempt onward                                                                                                                                                                                                                         |
| Thinking ceiling           | `PI_THINKING_CEILING`            | `high`                   | Max thinking level for phase-aware thinking (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`). Recon, specialist, judgment, and ask turns ask for `medium`; other phases ask for `low`. On `anthropic-messages`, one review orchestrator session holds the highest level of its phases, because a mid-session effort change rewrites the prompt cache |
| Provider transport retries | `PI_PROVIDER_RETRY_MAX`          | `2`                      | Extra transport attempts per provider request on retryable 429/5xx/network failures; `0` disables provider transport retry, not Core turn retry after a retryable assistant error (`SESSION_TURN_RETRY_MAX`)                                                                                                                                              |
| Provider retry delay cap   | `PI_PROVIDER_MAX_RETRY_DELAY_MS` | `60000`                  | Bounds a provider-requested retry delay (e.g. `Retry-After`); must be strictly less than `PROVIDER_PROMPT_TIMEOUT_MS` (fail-fast at startup)                                                                                                                                                                                                              |
| Agent events enabled       | `AGENT_EVENTS_ENABLED`           | `true`                   | Persist metadata-only agent lifecycle and decision/publish events to `agent_events`; fail-soft when disabled or on writer errors. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.                                                                                                                                    |
| Agent events retention     | `AGENT_EVENTS_RETENTION_SECONDS` | `2592000`                | TTL delete for `agent_events` and `agent_feedback` by `recorded_at` (30d, same as work retention). `0` keeps rows forever. Work-item deletion still sets `work_item_id` null.                                                                                                                                                                             |
| Models catalog path        | `MODELS_JSON_PATH`               | empty                    | optional absolute/relative path to Pi `models.json`; when empty, looks for `models.json` at `process.cwd()` (Docker: `/app/models.json`)                                                                                                                                                                                                                  |
| PostHog token              | `POSTHOG_PROJECT_TOKEN`          | empty                    | optional analytics, worker AI traces, and web and worker logs; empty token sends nothing and opens no trace client. Product events stay metadata. AI traces include credential-redacted repository text. Logs are the redacted lines the host prints. Failed sink construction restores a no-op sink. OSS installs need no PostHog setup.                 |
| PostHog host               | `POSTHOG_HOST`                   | empty                    | optional host override when token is set; empty uses `https://us.i.posthog.com`                                                                                                                                                                                                                                                                           |

<!-- GENERATED:configuration-required:end -->

## Tuning

`REVIEW_RECOVERY_ENABLED` is not a setting. A process that still has the name
in its environment boots, and the name is not read. Retries reconcile GitHub writes from `publish_records` and `operation_intents`, and `ask`, `description`, `verification`, and `review` resend validated outputs saved in `work_output_artifacts` (migration 048) when a transient pre-acceptance delivery failure retries on the same head SHA. Rows are deleted after publication completes and cascade with work-item retention. Workers no longer read or write the historical `review_run_artifacts` table from migration 037; work-item retention still cascades any leftover rows. See [rollout](operations.md#review-reliability-rollout).

`REVIEW_TESTS_EVIDENCE` defaults to `false`. Set it to `true` or `false`. Empty uses the default. `1`, `yes`, and `TRUE` fail startup with `config.invalid_enum`. It is not a `FEATURE_*` mode. `true` makes a tests coverage gap name files that specialist opened. Path checks apply either way. A sensitive path is rejected even when the pull request changes it.

Set `REVIEW_CHECK_FAIL_SEVERITY` in `.env` to `P0`, `P1`, `P2`, or `P3`. The default is `P2`. Findings at that severity or higher fail the `PR Agent Review` check. `P3` fails the check only when the threshold is `P3`. An empty string fails startup with `config.invalid_enum`. There is no `off` value. In code the value is `cfg.review.checkFailSeverity`.

`AGENT_EVENTS_ENABLED` controls local metadata audit persistence only.
`POSTHOG_PROJECT_TOKEN` independently enables PostHog, which then receives product
events, worker AI traces, and the structured logs of web and worker.

AI traces are independent of agent events. They are
worker-only and require `POSTHOG_PROJECT_TOKEN`. The web process does not emit
them. Each event is at most 1 MiB after redaction. The worker queues at most
400 spans and 8 MiB, and flushes every 500 ms. A full queue, or an event that
still does not fit, sends the event metadata-only through a separate reserve of
50 events and 64 KiB. Past that reserve the event is dropped and logged. Neither
path blocks agent work.
GitHub tokens, npm tokens, provider keys, and database URLs that include a
password are redacted before send. Content can still contain proprietary
code. These limits are private constants in `src/traces/recorder.ts`, not env
knobs.

Migration 040 drops the old trace tables. That drop locks `agent_work_items`
and fails after 3 seconds if the lock is busy. Retry when the lock clears.
Upgrade web and worker together.

<!-- GENERATED:configuration-tuning:start -->

| Name                          | Env var                                   | Default                     | Notes                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------- | ----------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider prompt timeout       | `PROVIDER_PROMPT_TIMEOUT_MS`              | `300000`                    | inactivity cap: abort if no provider activity this long                                                                                                                                                                                                                                                                                                             |
| Specialist timeout            | `REVIEW_SPECIALIST_TIMEOUT_MS`            | `900000`                    | total wall-clock budget for one specialist, including jitter, retries, and validation repair                                                                                                                                                                                                                                                                        |
| Tests evidence gate           | `REVIEW_TESTS_EVIDENCE`                   | `false`                     | When `true`, a tests coverage gap must name paths that specialist opened in this run's evidence ledger. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup. Not a `FEATURE_*` mode.                                                                                                                                                |
| Review check fail severity    | `REVIEW_CHECK_FAIL_SEVERITY`              | `P2`                        | Open findings at this severity or stricter fail the `PR Agent Review` check (`P0`, `P1`, `P2`, `P3`). `P3` fails only when set to `P3`. Empty fails startup with `config.invalid_enum`. Not a `FEATURE_*` mode.                                                                                                                                                     |
| Slash command allowlist       | `SLASH_ALLOWED_ASSOCIATIONS`              | `OWNER,MEMBER,COLLABORATOR` | comma-separated GitHub comment author associations allowed to run slash commands; valid values: `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`, `NONE`, `MANNEQUIN`; set `*` to allow all                                                                                                                                |
| Maintainer decision allowlist | `MAINTAINER_DECISION_ASSOCIATIONS`        | `OWNER,MEMBER,COLLABORATOR` | comma-separated GitHub author associations whose non-bot inline replies may support a dismissal; missing user or association metadata fails closed; `*` is not allowed                                                                                                                                                                                              |
| Review worker concurrency     | `REVIEW_CONCURRENCY`                      | `2`                         | pg-boss review queue workers                                                                                                                                                                                                                                                                                                                                        |
| Ask worker concurrency        | `ASK_CONCURRENCY`                         | `1`                         | pg-boss ask queue workers; worker parallelism only. same-mention deduplication across replicas comes from ask intake, not this knob                                                                                                                                                                                                                                 |
| Ask actor outstanding         | `ASK_ACTOR_MAX_OUTSTANDING`               | `2`                         | maximum queued or running asks for one actor in one installation                                                                                                                                                                                                                                                                                                    |
| Ask repository outstanding    | `ASK_REPOSITORY_MAX_OUTSTANDING`          | `8`                         | maximum queued or running asks for one repository                                                                                                                                                                                                                                                                                                                   |
| Ask installation outstanding  | `ASK_INSTALLATION_MAX_OUTSTANDING`        | `32`                        | maximum queued or running asks across one installation                                                                                                                                                                                                                                                                                                              |
| Ask actor burst               | `ASK_ACTOR_BURST`                         | `3`                         | token-bucket burst capacity for one actor                                                                                                                                                                                                                                                                                                                           |
| Ask repository burst          | `ASK_REPOSITORY_BURST`                    | `12`                        | token-bucket burst capacity for one repository                                                                                                                                                                                                                                                                                                                      |
| Ask installation burst        | `ASK_INSTALLATION_BURST`                  | `48`                        | token-bucket burst capacity for one installation                                                                                                                                                                                                                                                                                                                    |
| Ask actor refill              | `ASK_ACTOR_REFILL_SECONDS`                | `60`                        | seconds per actor token                                                                                                                                                                                                                                                                                                                                             |
| Ask repository refill         | `ASK_REPOSITORY_REFILL_SECONDS`           | `10`                        | seconds per repository token                                                                                                                                                                                                                                                                                                                                        |
| Ask installation refill       | `ASK_INSTALLATION_REFILL_SECONDS`         | `1`                         | seconds per installation token                                                                                                                                                                                                                                                                                                                                      |
| Ask provider budget           | `ASK_PROVIDER_BUDGET_TOKENS`              | `0`                         | installation-wide token budget per window; counts each distinct ask computation once; `0` disables this check                                                                                                                                                                                                                                                       |
| Ask provider window           | `ASK_PROVIDER_BUDGET_WINDOW_SECONDS`      | `86400`                     | provider budget window in seconds; the window rolls on wall-clock time even while reservations are outstanding                                                                                                                                                                                                                                                      |
| Ask provider reservation      | `ASK_PROVIDER_RESERVATION_TOKENS`         | `16384`                     | per-ask reservation when the provider does not report usage; must not exceed an enabled provider budget                                                                                                                                                                                                                                                             |
| Description concurrency       | `DESCRIPTION_CONCURRENCY`                 | `1`                         | pg-boss description queue workers                                                                                                                                                                                                                                                                                                                                   |
| Verification concurrency      | `VERIFICATION_CONCURRENCY`                | `3`                         | pg-boss verification queue workers                                                                                                                                                                                                                                                                                                                                  |
| Ack worker concurrency        | `ACK_CONCURRENCY`                         | `2`                         | reactions + progress stub; also `agent-work-ci-projection`                                                                                                                                                                                                                                                                                                          |
| Installation group cap        | `INSTALLATION_GROUP_CONCURRENCY`          | `2`                         | pg-boss group policy                                                                                                                                                                                                                                                                                                                                                |
| Queue retry limit             | `QUEUE_RETRY_LIMIT`                       | `3`                         | pg-boss job retries per delivery; each work item admits at most `QUEUE_RETRY_LIMIT + 1` fresh work attempts, including substantive resumes; lifecycle claims and hops are free                                                                                                                                                                                      |
| Queue retry delay             | `QUEUE_RETRY_DELAY_SECONDS`               | `30`                        |                                                                                                                                                                                                                                                                                                                                                                     |
| Queue retry delay max         | `QUEUE_RETRY_DELAY_MAX_SECONDS`           | `300`                       |                                                                                                                                                                                                                                                                                                                                                                     |
| Job expire                    | `QUEUE_EXPIRE_IN_SECONDS`                 | `3600`                      |                                                                                                                                                                                                                                                                                                                                                                     |
| Job heartbeat                 | `QUEUE_HEARTBEAT_SECONDS`                 | `60`                        | min 10                                                                                                                                                                                                                                                                                                                                                              |
| Queue polling interval        | `QUEUE_POLLING_INTERVAL_SECONDS`          | `0.5`                       | pg-boss ordinary poll and LISTEN/NOTIFY backstop interval in seconds; deferred, retried, and backlog delivery still polls at this interval; min 0.5                                                                                                                                                                                                                 |
| Job retention                 | `QUEUE_RETENTION_SECONDS`                 | `1209600`                   |                                                                                                                                                                                                                                                                                                                                                                     |
| Job delete after              | `QUEUE_DELETE_AFTER_SECONDS`              | `604800`                    |                                                                                                                                                                                                                                                                                                                                                                     |
| Shutdown drain budget         | `SHUTDOWN_DRAIN_TIMEOUT_SECONDS`          | `25`                        | graceful pg-boss stop wait (s) on SIGTERM/SIGINT, then handlers settle and durable work dispatches get one more `SHUTDOWN_SETTLE_TIMEOUT_MS` window before the pool closes                                                                                                                                                                                          |
| Webhook event retention       | `WEBHOOK_EVENTS_RETENTION_SECONDS`        | `2592000`                   | delete aged webhook_events and their replay rows, plus duplicate-arrival metadata by its own received_at (30d); disabled scheduled retention leaves evidence unpurged                                                                                                                                                                                               |
| PR actor lease TTL            | `PR_ACTOR_LEASE_TTL_SECONDS`              | `900`                       | lease validity window; a crashed holder's lease becomes stealable after this                                                                                                                                                                                                                                                                                        |
| PR actor lease renewal        | `PR_ACTOR_LEASE_RENEWAL_INTERVAL_SECONDS` | `120`                       | holder renewal cadence; must be less than `PR_ACTOR_LEASE_TTL_SECONDS` (startup validation)                                                                                                                                                                                                                                                                         |
| Agent work retention          | `AGENT_WORK_RETENTION_SECONDS`            | `2592000`                   | delete terminal agent_work_items older than this; also bounds same-mention ask deduplication, since the retained ask row is the join evidence                                                                                                                                                                                                                       |
| Retention schedule            | `RETENTION_CRON`                          | `17 3 * * *`                | cron for the worker cleanup sweep                                                                                                                                                                                                                                                                                                                                   |
| Retention enabled             | `RETENTION_ENABLED`                       | `true`                      | toggle the scheduled cleanup sweep. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.                                                                                                                                                                                                                                            |
| Log level                     | `LOG_LEVEL`                               | `info`                      |                                                                                                                                                                                                                                                                                                                                                                     |
| Pretty logs                   | `LOG_PRETTY`                              | dev `true`, prod `false`    | Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup.                                                                                                                                                                                                                                                                                |
| Redact logs                   | `LOG_REDACT`                              | `true`                      | gate PII pattern redaction (emails, phone numbers, credit cards, non-loopback IPv4 addresses, and IBANs) across `evlog`, PostHog events, exceptions, and logs, and PostHog AI traces; secret-shaped substrings are always scrubbed and `agent_events` uses field allowlisting. Accepts only `true`/`false` (empty → default); legacy `1`/`yes`/`TRUE` fail startup. |
| Capture PostHog AI content    | `POSTHOG_CAPTURE_AI_CONTENT`              | `false`                     | opt-in capture of prompt/completion content in PostHog AI traces (default `false`; metadata-only when false). Accepts only `true`/`false`.                                                                                                                                                                                                                          |
| Strict role secrets           | `STRICT_ROLE_SECRETS`                     | `false`                     | fail startup when secrets belonging to the other process role are present in the environment (`false` scrubs unused role secrets at boot for single-`.env` compatibility; `true` fails fast).                                                                                                                                                                       |
| Git sandbox mode              | `GIT_SANDBOX_MODE`                        | `auto`                      | controls OS-level sandboxing for local git subprocesses (`auto`, `strict`, or `off`).                                                                                                                                                                                                                                                                               |

<!-- GENERATED:configuration-tuning:end -->

Former env tuning knobs (tool-round caps, byte limits, timeouts, anchor-menu
caps, CI-summary waits, workspace limits) are now code constants in
`src/settings/constants.ts` and `src/settings/reviewConstants.ts`. See the tables below.

Progress ownership conflicts use the existing `warn` log level. No new setting
is required. See [the queue runbook](agent-work-ops.md#inspect-queue-health).

CI projection delivery attribution lives in pg-boss job JSON, independently of
`AGENT_EVENTS_ENABLED`; no new setting is required. Job retention (14 days by
default) and post-completion deletion (seven days) bound the evidence lifetime.
Inspection and rollout:
[the queue runbook](agent-work-ops.md#ci-projection-delivery-attribution).

### Project `models.json` (optional Pi catalog)

`loadConfig()` resolves an optional Pi `models.json` catalog path (strict subset parsed in [`src/agent/runtime/modelsCatalog.ts`](../src/agent/runtime/modelsCatalog.ts)). **`ROLE=worker`** validates that `PI_PROVIDER` / `PI_MODEL` (and orchestrator/fallback pairs when set) resolve against built-ins ∪ that file before any agent session starts. **`ROLE=web`** only resolves the path and keeps the env selection strings for boot logs. It does not construct Core sessions or overlay the catalog into a live `Models` collection. Selection stays in env; the file is only the catalog.

**Resolution order**

1. `MODELS_JSON_PATH` when set (must exist; absolute or cwd-relative).
2. Else `models.json` at `process.cwd()` (Docker image workdir: `/app/models.json`).

- Missing catalog → today’s env + built-in provider path (`modelsJsonPath: null`). On **worker**, a non-built-in `PI_PROVIDER` fails with an error that includes the path that was looked for.
- Present but invalid, or selection not found → **worker** `loadConfig()` throws; **web** accepts the env strings without catalog validation.
- Prefer `$ENV_VAR` / `${ENV_VAR}` for `apiKey` values. Sample: [`models.json.example`](../models.json.example). Do not commit a real API-key-bearing catalog; keep injection operator-side. Model `cost` fields are USD per 1M tokens (`input` / `output` / `cacheRead` / `cacheWrite`). Use `0` only for free local models; billed proxies need real rates so cache accounting is not silently free.
- **How the file reaches Docker `/app/models.json`:**
  - **Build context:** if repo-root `models.json` exists at `docker build` time (e.g. Dokploy patch), the image copies it to `/app/models.json`. Missing file → build succeeds, no catalog in the image.
  - **Runtime mount:** add `./models.json:/app/models.json:ro` yourself. The committed compose file does not. Create the host file first. A missing path becomes a directory.
  - **Override path:** set `MODELS_JSON_PATH` when the catalog is not at cwd.

### External model provider secrets

Loaded by `loadConfig()` into a redaction-safe map and never logged. Set the secret(s) for your `PI_PROVIDER`.

<!-- GENERATED:configuration-external-secrets:start -->

| Env var                        | Purpose                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`               | OpenAI provider                                                                                               |
| `ANTHROPIC_API_KEY`            | Anthropic provider                                                                                            |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Google provider. If empty, pi-ai also reads `GEMINI_API_KEY` from the process environment. Either name works. |

<!-- GENERATED:configuration-external-secrets:end -->

### Custom model providers

Point `PI_PROVIDER` at a `models.json` key to use an OpenAI-compatible proxy or a local server. Copy [`models.json.example`](../models.json.example) and keep the file operator-side. Never commit a real API key.

Pi reference (upstream `earendil-works/pi`):

- Custom models and catalog format, with Ollama and proxy examples: [packages/coding-agent/docs/models.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md).
- Built-in provider catalog code: [packages/ai](https://github.com/earendil-works/pi/tree/main/packages/ai).
- Provider extensions (`registerProvider`, OAuth flows): [packages/coding-agent/docs/custom-provider.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/custom-provider.md). Those are code extensions, not catalog entries, so they do not apply to the `models.json` below.

Base provider fields (parsed in [`src/agent/runtime/modelsCatalog.ts`](../src/agent/runtime/modelsCatalog.ts)):

| Field        | Required | Notes                                                                                                                              |
| ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`    | Yes      | Server URL, for example `https://llm.example.com/v1` or `http://localhost:11434/v1`                                                |
| `api`        | Yes      | Request shape; see known values below                                                                                              |
| `apiKey`     | Yes      | Plain value, a dummy like `ollama` for keyless local servers, or a whole-value `$VAR` / `${VAR}` template resolved from worker env |
| `authHeader` | No       | Set `true` when the server expects the key as an `Authorization` header                                                            |
| `headers`    | No       | Extra per-request headers                                                                                                          |
| `compat`     | No       | Request-shape flags for every model on the provider; see `compat` shape below                                                      |
| `models`     | Yes      | Non-empty array; see model fields below                                                                                            |

Model fields (every entry is an object; `models` must be a non-empty array):

| Field              | Type                    | Default    | Notes                                                            |
| ------------------ | ----------------------- | ---------- | ---------------------------------------------------------------- |
| `id`               | non-empty string        | required   | Model id sent to the server                                      |
| `name`             | non-empty string        | the `id`   | Display name only                                                |
| `reasoning`        | boolean                 | `false`    | Set `true` for reasoning-capable models so thinking levels apply |
| `input`            | `["text"]` / image list | `["text"]` | Non-empty array of `text` and `image`                            |
| `contextWindow`    | positive number         | `128000`   | Context window in tokens                                         |
| `maxTokens`        | positive number         | `16384`    | Max output tokens per request                                    |
| `cost`             | cost object             | all zeros  | USD per 1M tokens; use `0` only for free local models            |
| `compat`           | compat object           | none       | Per-model flags, merged over the provider `compat`               |
| `thinkingLevelMap` | level map               | none       | Maps PR Agent thinking levels to the model's own effort values   |

`cost` shape: `{ "input": 0.15, "output": 0.6, "cacheRead": 0.075, "cacheWrite": 0.1875 }`. Each rate is a non-negative number; missing entries default to `0`. Billed proxies need real rates or cache accounting stays silently free.

`compat` shape: `{ "supportsDeveloperRole": false, "supportsReasoningEffort": false }`. Optional boolean flags include `supportsStore`, `supportsDeveloperRole`, `supportsReasoningEffort`, `supportsUsageInStreaming`, `supportsStrictMode`, `supportsOpenAIGrammarTools`, `forceAdaptiveThinking`, `supportsTemperature`, `supportsStrictTools`, `supportsMidConvoEffort`, `supportsMidConvoSystemMessages`, `supportsMidConvoToolAdditions`, `supportsMidConvoToolChanges`, `sendSessionAffinityHeaders`, `requiresToolResultName`, `requiresAssistantAfterToolResult`, `requiresNonNullAssistantContent`, `requiresThinkingAsText`, `requiresReasoningContentOnAssistantMessages`, `supportsThinkingTokenBudget`, and `supportsLongCacheRetention`. Non-boolean `compat` fields are also accepted: picklists `sessionAffinityFormat` (`"openai"`, `"openai-nosession"`, `"openrouter"`), `maxTokensField` (`"max_completion_tokens"`, `"max_tokens"`), `thinkingFormat` (`"openai"`, `"openrouter"`, `"deepseek"`, `"together"`, `"baseten"`, `"zai"`, `"qwen"`, `"chat-template"`, `"qwen-chat-template"`, `"string-thinking"`), and `thinkingTokenBudgetField` (`"thinking_token_budget"`, `"thinking_budget"`, `"thinking_budget_tokens"`); literal `cacheControlFormat` (`"anthropic"`); and record maps `chatTemplateKwargs` and `chatTemplateArgs` whose values are strings, numbers, booleans, `null`, or `{ "$var": "thinking.enabled" | "thinking.effort" | "thinking.budget", "omitWhenOff"?: boolean }`. Some OpenAI-compatible servers (Ollama, vLLM, SGLang) do not understand the `developer` role or `reasoning_effort`; set the flags to `false` so Pi sends a `system` message and skips the effort parameter instead.

For `anthropic-messages` providers, Pi reads `forceAdaptiveThinking`, `supportsTemperature`, `supportsStrictTools`, `supportsMidConvoEffort`, `supportsMidConvoSystemMessages`, `supportsMidConvoToolAdditions`, and `supportsMidConvoToolChanges` as Anthropic Messages capabilities. Claude models that accept only adaptive thinking (Opus 4.7 and later) need `"forceAdaptiveThinking": true` and `"supportsTemperature": false` when a gateway serves them under a `models.json` entry; otherwise Pi sends budget thinking and a temperature the model rejects. With `forceAdaptiveThinking`, transcript compaction also drops thinking blocks from the turns it keeps, because those blocks are bound to the prefix that compaction rewrites.

`thinkingLevelMap` shape: `{ "high": "high", "xhigh": "max", "minimal": null }`. Keys are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. A string value is sent as the model's effort; `null` marks the level unsupported, so PR Agent clamps to the nearest supported level. `PI_THINKING_CEILING` still caps the level before mapping.

`headers` shape: a flat object of string values, for example `{ "X-Project": "reviews" }`. Values are literal; only `apiKey` expands `$VAR` / `${VAR}`.

Provider `api` selects the request shape. Known values include `openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`, `azure-openai-responses`, `openai-codex-responses`, `mistral-conversations`, `bedrock-converse-stream`, `google-vertex`, and `pi-messages`. The configuration schema accepts any non-empty `api` string, but worker boot and the model catalog overlay validate every provider `api` against those 10 known values and reject unknown values with `Invalid models.json schema: unknown provider api: <api>`. `ROLE=web` skips catalog validation.

Local server (Ollama). Only `id` is required per model, and the key is a dummy because Ollama ignores it:

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "compat": { "supportsDeveloperRole": false, "supportsReasoningEffort": false },
      "models": [{ "id": "llama3.1:8b" }, { "id": "qwen2.5-coder:7b" }]
    }
  }
}
```

```bash
PI_PROVIDER=ollama
PI_MODEL=qwen2.5-coder:7b
```

Fully specified model (billed proxy with real rates and image input):

```json
{
  "providers": {
    "my-proxy": {
      "baseUrl": "https://llm.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$MY_PROXY_API_KEY",
      "authHeader": true,
      "headers": { "X-Project": "reviews" },
      "models": [
        {
          "id": "internal-model",
          "name": "Internal Model",
          "reasoning": false,
          "input": ["text", "image"],
          "contextWindow": 128000,
          "maxTokens": 16384,
          "cost": { "input": 0.15, "output": 0.6, "cacheRead": 0.075, "cacheWrite": 0.1875 }
        }
      ]
    }
  }
}
```

Anthropic-compatible endpoint. Same fields, different `api` shape:

```json
{
  "providers": {
    "anthropic-gateway": {
      "baseUrl": "https://gateway.example.com/anthropic",
      "api": "anthropic-messages",
      "apiKey": "${GATEWAY_API_KEY}",
      "models": [{ "id": "gateway-model", "contextWindow": 200000, "maxTokens": 8192 }]
    }
  }
}
```

```bash
PI_PROVIDER=anthropic-gateway
PI_MODEL=gateway-model
GATEWAY_API_KEY=secret
```

Minimal example (OpenAI-compatible proxy):

```json
{
  "providers": {
    "my-proxy": {
      "baseUrl": "https://llm.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$MY_PROXY_API_KEY",
      "authHeader": true,
      "models": [{ "id": "internal-model", "contextWindow": 128000, "maxTokens": 16384 }]
    }
  }
}
```

Required env next to the catalog:

```bash
PI_PROVIDER=my-proxy
PI_MODEL=internal-model
MY_PROXY_API_KEY=secret
```

Strict-subset notes. PR Agent parses a subset of the Pi catalog, and unknown fields throw (`unknown field <section>.<key>`). `oauth`, `modelOverrides`, `samplingParams`, and `promptCache` are not accepted; drop them from the file. `api` and `baseUrl` live on the provider only; per-model overrides of them are not accepted. Per-model `compat` and `thinkingLevelMap` are accepted (see above). `apiKey` templates are whole-value only: `$VAR` or `${VAR}`. Inline mixing and shell execution are not supported. The **worker** validates the selection at boot; **web** keeps the env strings without catalog validation. Deliver the file with one of the three paths above (build-context copy, runtime mount on both services, or `MODELS_JSON_PATH`).

Verification:

1. Recreate the worker so it picks up the catalog and env.
2. Worker boot passes without a `models_json` or selection error.
3. Open a small test PR and comment `/ask` as an allowed association. An answer proves the provider serves requests.
4. `provider.model_not_found` means the provider and model pair was not found; check the spelling of `PI_PROVIDER` and `PI_MODEL` against the catalog.

---

Retries use `QUEUE_RETRY_LIMIT`, `QUEUE_RETRY_DELAY_SECONDS`, and `QUEUE_RETRY_DELAY_MAX_SECONDS`. Backoff is always on. A review may use `QUEUE_RETRY_LIMIT + 1` attempts. Preparing a workspace and replaying a triage patch count. A start that dies before the provider answers still counts. A new worker may finish that same review from the saved result without another model call. Once the cap is used, another fresh start fails with `agent_work.attempts_exhausted`. A failure before the work is admitted does not spend an attempt.

An unconfirmed publish stops that run even when retries remain. A failed evidence read still retries until `QUEUE_RETRY_LIMIT + 1`. There is no separate switch for that.

---

## Compiled values

These values are compiled into the program. You do not set them in `.env`. They live in `src/settings/constants.ts` and `src/settings/reviewConstants.ts` and are re-exported through `src/settings/index.ts`.

### Agent work (queues)

| Symbol                                     | Value / role                                                                                                                                                                                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACK_QUEUE`                                | `agent-work-ack`                                                                                                                                                                                                                                                           |
| `CI_PROJECTION_QUEUE`                      | `agent-work-ci-projection`. worker renders CI cells from `pr_head_ci_state`. `check_run`, `status`, `workflow_run`, and `check_suite` intake send a 5s debounced job per head                                                                                              |
| `CI_PROJECTION_DEBOUNCE_SECONDS`           | 5, debounce window and initial retry backoff delay (seconds) for CI projection jobs                                                                                                                                                                                        |
| `CI_PROJECTION_MAX_RETRIES`                | 5, maximum retry attempts for transient CI projection or `pending-refresh` failures before clearing `projection_repair_pending`                                                                                                                                            |
| `CI_PROJECTION_RETRY_MAX_DELAY_SECONDS`    | 60, cap on exponential backoff delay (seconds) for CI projection retries (`5, 10, 20, 40, 60`)                                                                                                                                                                             |
| `REVIEW_QUEUE`                             | `agent-work-review`                                                                                                                                                                                                                                                        |
| `ASK_QUEUE`                                | `agent-work-ask`                                                                                                                                                                                                                                                           |
| `DESCRIPTION_QUEUE`                        | `agent-work-description`                                                                                                                                                                                                                                                   |
| `TRIAGE_QUEUE`                             | `agent-work-triage`                                                                                                                                                                                                                                                        |
| `VERIFICATION_QUEUE`                       | `agent-work-verification`                                                                                                                                                                                                                                                  |
| `ACK_DEAD_LETTER_QUEUE`                    | `agent-work-ack-dead`                                                                                                                                                                                                                                                      |
| `REVIEW_DEAD_LETTER_QUEUE`                 | `agent-work-review-dead`                                                                                                                                                                                                                                                   |
| `ASK_DEAD_LETTER_QUEUE`                    | `agent-work-ask-dead`                                                                                                                                                                                                                                                      |
| `DESCRIPTION_DEAD_LETTER_QUEUE`            | `agent-work-description-dead`                                                                                                                                                                                                                                              |
| `TRIAGE_DEAD_LETTER_QUEUE`                 | `agent-work-triage-dead`                                                                                                                                                                                                                                                   |
| `VERIFICATION_DEAD_LETTER_QUEUE`           | `agent-work-verification-dead`                                                                                                                                                                                                                                             |
| `CI_PROJECTION_DEAD_LETTER_QUEUE`          | `agent-work-ci-projection-dead`                                                                                                                                                                                                                                            |
| `RETENTION_QUEUE`                          | `agent-work-retention`. scheduled cleanup sweep                                                                                                                                                                                                                            |
| `RETENTION_QUEUE_POLLING_INTERVAL_SECONDS` | 60                                                                                                                                                                                                                                                                         |
| `DEFERRED_HEAD_SHA`                        | worker resolves head SHA                                                                                                                                                                                                                                                   |
| `AUTOMATED_PR_ACTIONS`                     | opened, synchronize, reopened, closed. accepted intake actions, not the auto-enqueue map; effective close cancels reviews and persists a closed/merged intake gate; only a newer reopen restores admission                                                                 |
| `REVIEW_TRUSTED_AUTHOR_ASSOCIATIONS`       | `OWNER`, `MEMBER`, `COLLABORATOR`; trusted fork authors reviewed on open in approval mode (see [features.md](features.md))                                                                                                                                                 |
| `DESCRIPTION_PUBLISH_LENS`                 | `description`                                                                                                                                                                                                                                                              |
| `ASK_PUBLISH_LENS`                         | `ask`                                                                                                                                                                                                                                                                      |
| `TRIAGE_PUBLISH_LENS`                      | `triage`                                                                                                                                                                                                                                                                   |
| `VERIFICATION_PUBLISH_LENS`                | `verification`                                                                                                                                                                                                                                                             |
| `VERIFICATION_STUB_MARKER`                 | `<!-- pr-agent:verification-stub -->` HTML marker in the single verification stub reply per finding thread                                                                                                                                                                 |
| `VERIFICATION_FAILURE_START` / `_END`      | Start `<!-- pr-agent:verification-failure -->`. End `<!-- /pr-agent:verification-failure -->`.                                                                                                                                                                             |
| `VERIFICATION_FAILURE_TEXT`                | `Verification did not complete. Run \`/verify\` to try again.`                                                                                                                                                                                                             |
| `publish_records.step` extras              | `ci_cell`, `commit_status`, `verification_failure`. CHECK values reserved for later writers                                                                                                                                                                                |
| `MAX_STORED_COMMENT_TEXT_LEN`              | 16384                                                                                                                                                                                                                                                                      |
| `RETENTION_DELETE_BATCH_SIZE`              | 5000, rows per batch in the retention sweep (each batch is its own transaction)                                                                                                                                                                                            |
| `PR_ACTOR_LEASE_DEFER_SECONDS`             | 15, delay between lease attempts. Arming needs a created/retry successor. Terminal current/next slots are reconciled before one guarded resend, without an extra wait. Lives in `src/agentWork/prActorLease.ts`, not settings.                                             |
| `STALE_QUEUED_WORK_GRACE_SECONDS`          | 300, queued dead-chain age for all five durable types when no lease/job is live (`agent_work_queued_stale`); the same tick then fails those rows with `queue_delivery_lost`. Added to `PR_ACTOR_LEASE_TTL_SECONDS` for lost-running marks, which recheck age and liveness. |
| `ESCALATED_TOOL_ROUNDS_MULTIPLIER`         | 2, factor applied to a base structured-loop tool-round budget on an escalated attempt (attempt 2 and later)                                                                                                                                                                |
| `ESCALATED_TOOL_ROUNDS_CAP`                | 4000, ceiling on any escalated tool-round budget                                                                                                                                                                                                                           |

A successful worker-side lease release wakes the oldest queued never-attempted waiter that has a pending watchdog hop and no pending retry delivery for the same resource and work type with an immediate unthrottled job. `PR_ACTOR_LEASE_DEFER_SECONDS` remains the delay for blocked deliveries without a release wake, watchdog retries, and crash recovery.

### Review output

Concurrent attempts to finish a review keep the first verdict, including acknowledgement and recovery. No new setting is required. A disabled commit status or an empty/deferred head needs no status write.

Review check runs are configured on, but optional installation access determines
their applicability for each run. When Checks write is available, the worker
starts `PR Agent Review` as `in_progress`. Enabled `FEATURE_COMMIT_STATUS`
independently starts `pr-agent/review` as `pending` when status write is available.
A remote check belongs to `(owner, repo, head SHA, name, external ID)`, with the
work-item ID as external ID. Duplicate recovery requires exactly one full-identity
match. Every terminal path uses `reviewVerdict(...).close`.
Full coverage concludes `failure` for open findings at or above
`REVIEW_CHECK_FAIL_SEVERITY` (default `P2`) and `success` when none block.
`P3` fails only when the threshold is `P3`. Partial coverage uses check
`neutral` and status `error` unless an open finding is already at or above
that threshold, in which case it is published failure, status `failure`, and
GitHub review `REQUEST_CHANGES`.
Cancellation, supersession, and stale-head replacement use check `cancelled`;
crash/unpublished uses `action_required`. Their statuses use `error`.
Commit-status keys remain per state (`review:commit_status:<resource>:<head>:<state>`).
Selected output is immutable. Surface state separately records applied,
skipped-for-this-run, blocked, or unresolved. Never-started optional surfaces
can be skipped; accepted or acceptance-uncertain effects stay applicable for
independent repair. Status recovery does not require a successful Checks read.

Fresh repository-specific installation preflight needs PR/content reads and
review/comment publication for new review work, not Contents write. Comments
and labels accept Issues or Pull requests grants at their endpoint's level.
Optional Checks/statuses reads and writes, Actions logs, all managed labels,
and reactions are run-scoped. Unknown CI-source reads stop after three persisted
failures per observation; a newer review observation reopens them. Repository
observation fanout touches at most 100 existing scoped heads per transaction;
projection repair discovers the remainder. A two-second total budget bounds metadata plus a
required cold mint/refresh. Unknown failures use a separate lease-fenced durable
`QUEUE_RETRY_LIMIT + 1` counter, reset after success, without model attempts or
escalation. Shared-circuit deferral spends no probe count. No new environment
flag is required. Receipt-only completion precedes new-output access checks.
See [rollout](operations.md#review-reliability-rollout).

Operators using branch protection must replace required checks named `PR Agent Security Review`, `PR Agent Quality Review`, or `PR Agent Tests Review` with `PR Agent Review`. New runs no longer create the three old check names.

| Symbol                                                                                                                                             | Role                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `REVIEW_SUMMARY_SENTINEL`                                                                                                                          | PR conversation summary marker                                                                    |
| `LEGACY_REVIEW_SUMMARY_SENTINELS`                                                                                                                  | Historical review summary markers retained for recognition                                        |
| `REVIEW_POINTER_BODY`                                                                                                                              | Legacy Files-tab stub copy retained for recognition                                               |
| `LEGACY_REVIEW_POINTER_BODIES`                                                                                                                     | Historical files-tab pointer text retained for recognition                                        |
| `REVIEW_POINTER_NOTE_LEAD`                                                                                                                         | Legacy first-publish pointer NOTE body retained for recognition                                   |
| `REVIEW_SIZES`                                                                                                                                     | Review size scale (`XS`–`XXL`) for the Size row and `size:` label                                 |
| `REVIEW_OVERVIEW_ALERT` / `REVIEW_FAILURE_ALERT`                                                                                                   | GitHub alert types (`NOTE`, `CAUTION`)                                                            |
| `REVIEW_PROGRESS_NOTE`                                                                                                                             | In-progress NOTE body                                                                             |
| `REVIEW_PROGRESS_QUEUED_NOTE`                                                                                                                      | Queued progress stub NOTE body (before the review worker claims the work item)                    |
| `REVIEW_PROGRESS_QUEUE_LABEL`                                                                                                                      | Queued progress stub table label for wait-queue rank (`Queue`)                                    |
| `reviewProgressCancelledNote` / `reviewCancelLastError` / `reviewCancelAttributionForClosedPr` / `sanitizeGithubLogin` / `ReviewCancelAttribution` | Cancelled progress stub notice, work-item last_error, closed-PR attribution, and login sanitizer  |
| `REVIEW_PROGRESS_SOURCE_AUTO` / `REVIEW_PROGRESS_SOURCE_SLASH`                                                                                     | Progress table source labels                                                                      |
| `LIGHTWEIGHT_REVIEW_COMPLETION_*`                                                                                                                  | Docs-only auto-review skip copy                                                                   |
| `REVIEW_CHECK_RUN_RESERVATION_STALE_MS`                                                                                                            | 300000                                                                                            |
| `REVIEW_CHECK_RUN_WAIT_FOR_ID_MS` / `REVIEW_CHECK_RUN_WAIT_POLL_MS`                                                                                | 15000 / 100. poll for a peer-started check run id before giving up                                |
| `OWN_COMMIT_STATUS_CONTEXT`                                                                                                                        | `pr-agent/review`. own commit status context excluded from head CI facts                          |
| `CI_STATE_MAX_CHECKS`                                                                                                                              | 200. max named checks stored on one `pr_head_ci_state` row; overflow drops the oldest other check |
| `REVIEW_CI_SUMMARY_MAX_FAILURES`                                                                                                                   | 3. max failing checks named in the facts-only CI headline                                         |
| `REVIEW_CI_SUMMARY_LOG_MAX_BYTES` / `REVIEW_CI_SUMMARY_LOG_PER_JOB_MAX_CHARS` / `REVIEW_CI_SUMMARY_LOG_MAX_JOBS`                                   | 24000 / 12000 / 3. condensed Actions log caps for the CI-summary LLM call                         |
| `REVIEW_CI_SUMMARY_LOG_RAW_TAIL_MULTIPLE`                                                                                                          | 4. raw log intake window is this many times the per-job char budget                               |
| `REVIEW_CI_SUMMARY_HEADLINE_MAX_CHARS` / `REVIEW_CI_SUMMARY_REASON_MAX_CHARS` / `REVIEW_CI_SUMMARY_FIX_HINT_MAX_CHARS`                             | 240 / 400 / 280. model-authored CI field caps                                                     |
| `REVIEW_CI_SUMMARY_GRANT_CHECKS` / `REVIEW_CI_SUMMARY_GRANT_ACTIONS` / `REVIEW_CI_SUMMARY_UNAVAILABLE`                                             | User-visible CI-row copy when Checks/Actions permission is missing, or status fetch fails         |
| `REVIEW_CI_SUMMARY_INCOMPLETE`                                                                                                                     | CI-row copy when the retrieved check-run page is incomplete                                       |
| `REVIEW_SIZE_TIER_*`                                                                                                                               | Advisory small/medium/large tier thresholds                                                       |
| `REVIEW_RISK_PATH_PATTERNS`                                                                                                                        | Path categories for trusted review context                                                        |
| `REVIEW_FINDING_FOOTNOTE_INLINE` / `REVIEW_FINDING_FOOTNOTE_SUMMARY` / `REVIEW_FINDING_FOOTNOTE_SUMMARY_P3`                                        | Finding row footnotes (P3 summary-only points at Fix all)                                         |
| `REVIEW_FINDINGS_NONE`                                                                                                                             | Empty findings table cell                                                                         |
| `AGENT_FIX_PROMPT_ACCORDION_SUMMARY`                                                                                                               | Review summary accordion title for the aggregate agent fix prompt                                 |
| `MAX_REVIEW_FOLLOW_UPS`                                                                                                                            | 5                                                                                                 |
| `REVIEW_FINDING_TITLE_MAX_CHARS`                                                                                                                   | 80                                                                                                |
| `REVIEW_FINDING_DETAIL_MAX_CHARS`                                                                                                                  | 4000                                                                                              |
| `REVIEW_FINDING_FIX_PROMPT_MAX_CHARS`                                                                                                              | 2000                                                                                              |
| `REVIEW_FINDING_SUGGESTED_CODE_MAX_CHARS`                                                                                                          | 2000                                                                                              |
| `REVIEW_FOLLOW_UP_MAX_CHARS`                                                                                                                       | 2000                                                                                              |
| `REVIEW_GATE_PROSE_MAX_CHARS`                                                                                                                      | 280. shared Mergeability and Blast Radius line cap                                                |
| `REVIEW_FINDING_SEVERITY_RATIONALE_MAX_CHARS`                                                                                                      | 280. published severity rationale cap, same length as gate prose                                  |
| `REVIEW_GATE_PROSE_UNASSESSED`                                                                                                                     | `Not assessed.` Deterministic fallback copy when synthesis cannot run                             |
| `REVIEW_SUMMARY_BODY_MAX_CHARS`                                                                                                                    | 60000                                                                                             |
| `REVIEW_SUMMARY_COMPACTION_NOTE`                                                                                                                   | Public note when summary is compacted                                                             |
| `REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX`                                                                                                           | Public note when finding rows are omitted                                                         |
| `MAX_REVIEW_PAYLOAD_FINDINGS`                                                                                                                      | 128                                                                                               |
| `MAX_SPECIALIST_FINDINGS`                                                                                                                          | 20 findings per specialist report                                                                 |
| `MAX_INLINE_REVIEW_COMMENTS`                                                                                                                       | 50                                                                                                |
| `MAX_THREAD_PUBLISH_CALLS`                                                                                                                         | 8 incremental COMMENT reviews per orchestrated run; the terminal close-outcome review is extra    |
| `REVIEW_FINALIZATION_WINDOW_MS`                                                                                                                    | 30000 reserved after model work for abort, durable writes, summary, checks, status, and labels    |
| `REVIEW_CANCEL_POLL_INTERVAL_MS`                                                                                                                   | 2000; how often a leased durable execute observes cancel or hold-loss and aborts the host signal  |
| `REVIEW_SEVERITY_RANK`                                                                                                                             | P0–P3 ordering                                                                                    |
| Label prefixes                                                                                                                                     | `LABEL_REVIEW_SIZE_PREFIX`, `LABEL_SECURITY_CONCERN`, `LABEL_CATEGORY_PREFIX`                     |
| `REPO_POLICY_DIRNAME`                                                                                                                              | `.pr-agent` directory at checkout root                                                            |
| `REPO_POLICY_EXTENSION`                                                                                                                            | `.mdc`                                                                                            |
| `MAX_REPO_POLICY_BYTES`                                                                                                                            | 32768 (aggregate content across accepted rules)                                                   |
| `MAX_REPO_POLICY_FILE_BYTES`                                                                                                                       | 8192                                                                                              |
| `MAX_REPO_POLICY_FILES`                                                                                                                            | 20                                                                                                |
| `MAX_REPO_POLICY_PATH_PATTERN_CHARS`                                                                                                               | 200                                                                                               |
| `MAX_REPO_POLICY_INSTRUCTION_CHARS`                                                                                                                | 1000                                                                                              |
| `AGENT_INSTRUCTION_FILENAMES`                                                                                                                      | `AGENTS.md`, `CLAUDE.md`, `REVIEW.md` (repo-root load order)                                      |
| `MAX_AGENT_INSTRUCTION_BYTES`                                                                                                                      | 65536 (aggregate content across accepted root files)                                              |
| `MAX_AGENT_INSTRUCTION_FILE_BYTES`                                                                                                                 | 32768                                                                                             |

`REVIEW_CANCEL_POLL_INTERVAL_MS` remains the cooperative signal-observation
backstop. Leased execution surfaces also reread durable cancellation in the final
mutation callback and then reassert lease ownership. This adds no knob and blocks
new feature output when cancellation is visible. Cancellation notices and verdict
cleanup retain their existing fences; requests already in flight cannot be withdrawn.

A failed stale review's pending replacement is cancelled even if its claim wins
concurrently. This uses the replacement's recorded lease epoch, not a new setting.
Queue deliveries cannot veto pending cancellation; successful handoff remains
exempt. Unconfirmed cancellation is logged as an error.

Stale-head replacement creation shares the review intake lock and reads persistent
lifecycle state after acquiring it. Accepted close/merge blocks replacement work
and progress ownership transfer. This adds no mode, setting or polling interval.
Retrying a stale review keeps changes already saved on its replacement.
Incoming-only fields are added; stored values win collisions. This needs no new
setting or polling interval.

#### Per-repo policy rules (`.pr-agent/*.mdc`)

Reviews bind `.pr-agent/*.mdc` from the pull request's recorded base commit. The workspace snapshot is `ok` when the base blobs passed the per-file cap, `absent` when the read succeeded and the allowlist was empty, or `unavailable` when the base sha was missing or the read failed. The `.mdc` per-file cap is 8192 bytes. The aggregate cap stays 32 KiB, with the existing file-count and frontmatter limits. Head copies are untrusted proposed changes. An over-cap blob is a drop, not a failed snapshot. Invalid policy warns and the review proceeds without binding rules. A failed base read binds nothing.

| Frontmatter / body | Type               | Cap                   | Role                                                                                              |
| ------------------ | ------------------ | --------------------- | ------------------------------------------------------------------------------------------------- |
| `globs`            | string or string[] | 200 chars per pattern | Include rule when a changed file matches; omit with no `alwaysApply` to always apply              |
| `alwaysApply`      | boolean            | optional              | `true` always includes the rule; omit both keys to always apply; `false` requires a matching glob |
| body               | markdown           | 1000 chars            | Rule prose from the base snapshot, injected as trusted policy when the rule applies               |

Legacy `.pr-agent.yml` is ignored. Rules augment prompts only. They never replace the structured specialist and summary contracts or change output schemas. No policy body may suppress, omit, or downgrade findings.

#### Root agent instruction files (`AGENTS.md` / `CLAUDE.md` / `REVIEW.md`)

On each review run, the worker loads `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` from the recorded base commit into a sibling trusted-context block. Head copies are untrusted proposed changes and are not binding. The per-file cap is 32768 bytes and the aggregate cap stays 64 KiB. Missing files are skipped and are not cited; oversized, unreadable, or empty files are skipped (warn logged). Bodies are injected raw. `@include` and pointer expansion are not performed. Ask, describe, and triage do not load these files. Verification reads `.mdc` rules from the same base snapshot and does not load these instruction files. Review prompts mention `AGENTS.md`, `CLAUDE.md`, or `REVIEW.md` only when that file was loaded.

`REVIEW.md` holds review-only guidance, the convention other review agents read from the repository root. It loads last, so an existing `AGENTS.md` or `CLAUDE.md` keeps its budget; when the aggregate cap is already spent, `REVIEW.md` is skipped with a warning. Its instructions follow the same anti-suppression rule as every trusted file: they can add checks, but they cannot skip paths, suppress, omit, or downgrade findings.

Example:

```mdc
---
globs:
  - "src/auth/**"
alwaysApply: false
---

Treat missing session checks as P1 minimum. Flag any new outbound HTTP without timeout.
```

### Review orchestration and agent loops

An orchestrated review computes its hard return deadline from the pg-boss job start time as `expireInSeconds * 0.8`. Model work stops `REVIEW_FINALIZATION_WINDOW_MS` before that deadline. Each specialist attempt uses the smaller of `REVIEW_SPECIALIST_TIMEOUT_MS` and the remaining model window.

| Symbol                                       | Default / role                                                                                                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_TOOL_ROUNDS`                            | 2000 for orchestrator reconnaissance and specialist investigation. The specialist timeout and the review deadline stop the run first.                           |
| `ORCHESTRATOR_JUDGMENT_MAX_TOOL_ROUNDS`      | 4 evidence rounds per specialist judgment turn. The next model request then offers only `publish_thread`, with three attempts. A blocked call uses one attempt. |
| `REVIEW_SEED_MAX_LINES_PER_FILE`             | 400. Lines opened per changed file in a risk-ordered context seed.                                                                                              |
| `REVIEW_SEED_MAX_TOTAL_BYTES`                | 256000. Upper bound on total bytes of changed-file excerpts in one seed, scaled down for smaller model context windows. 0 disables seed excerpts and diffs.     |
| `REVIEW_SEED_MAX_DIFF_BYTES`                 | 256000. Upper bound on total bytes of unified diffs in one seed across risk-prioritized changed files, scaled down for smaller model context windows.           |
| `REVIEW_SEED_MAX_DIFF_BYTES_PER_FILE`        | 64000. Per-file byte cap for unified diffs included in the seed. Oversized diffs still guide excerpt windows.                                                   |
| `REVIEW_SEED_HUNK_CONTEXT_LINES`             | 20. Fallback context lines around changed hunks when no enclosing symbol sits nearby.                                                                           |
| `REVIEW_SEED_SYMBOL_EXPAND_MAX_LINES`        | 80. Maximum distance to expand a hunk window to its enclosing or next symbol from the symbol index.                                                             |
| `REVIEW_SEED_MAX_WINDOW_LINES`               | 160. Line cap for one enclosing-symbol or hunk excerpt window in a seed.                                                                                        |
| `REVIEW_SEED_WINDOW_MERGE_GAP`               | 10. Maximum line gap between adjacent excerpt windows before they merge.                                                                                        |
| `REVIEW_SEED_LIST_MAX_ENTRIES`               | 100. Changed files listed in the seed before further files are omitted.                                                                                         |
| `REVIEW_SEED_PROMPT_OVERHEAD_TOKENS`         | 24000. Token reserve subtracted from a model context window for system prompt, tools, and initial turns before sizing review seeds.                             |
| `REVIEW_SEED_OUTPUT_RESERVE_MAX_TOKENS`      | 16384. Upper cap on output tokens reserved from a model context window so models with near-window `maxTokens` keep their input budget.                          |
| `REVIEW_SEED_CONTEXT_SHARE`                  | 0.65. Maximum fraction of remaining input context window allocated to initial review seed diffs, excerpts, and surrounding context.                             |
| `REVIEW_SEED_BYTES_PER_TOKEN`                | 3. Conservative bytes-per-token factor used when converting available context tokens into review seed byte budgets.                                             |
| `SEED_IO_CONCURRENCY`                        | 8. Maximum concurrent file diff or excerpt reads while building the changed-file seed.                                                                          |
| `SLICE_IO_CONCURRENCY`                       | 8. Maximum concurrent workspace reads while materializing surrounding context slices, brief slices, and cited judgment excerpts.                                |
| `SURROUNDING_CONTEXT_MAX_TOTAL_BYTES`        | 160000. Upper bound on total bytes of statically pre-seeded surrounding context slices, scaled down for smaller model context windows.                          |
| `SURROUNDING_CONTEXT_MAX_FILES`              | 36. Maximum surrounding files pre-seeded before reconnaissance.                                                                                                 |
| `SURROUNDING_CONTEXT_MAX_LINES_PER_FILE`     | 80. Line cap per statically pre-seeded surrounding context file.                                                                                                |
| `BRIEF_SLICE_MAX_LINES`                      | 120. Line cap per server-materialized surrounding context slice requested by reconnaissance.                                                                    |
| `BRIEF_SLICE_ANCHOR_PADDING_LINES`           | 5. Context lines added around narrow reconnaissance risk anchors when materializing slices.                                                                     |
| `BRIEF_SLICE_MAX_TOTAL_BYTES`                | 200000. Upper bound on total bytes of context slices materialized per specialist, scaled down for smaller model context windows.                                |
| `JUDGMENT_EXCERPT_CONTEXT_LINES`             | 3. Lines of surrounding context included with each cited range.                                                                                                 |
| `JUDGMENT_EXCERPT_MAX_LINES`                 | 60. Line cap for one cited excerpt.                                                                                                                             |
| `JUDGMENT_EXCERPT_MAX_TOTAL_BYTES`           | 128000. Total bytes of cited excerpts in one judgment turn.                                                                                                     |
| `ORCHESTRATOR_JUDGMENT_MAX_SESSIONS`         | 4. Overlapping reports are judged in parallel up to this many sessions. 1 restores serial judgment.                                                             |
| `MAX_PR_FILES_LISTED`                        | 300, within the GitHub API cap                                                                                                                                  |
| `MAX_PR_FILES_PATCH_BYTES`                   | 500000 (aggregate retained patch byte budget; oversized patches are omitted individually without blocking smaller later patches that still fit)                 |
| `REVIEW_ANCHOR_MENU_MAX_RANGES_PER_FILE`     | 20                                                                                                                                                              |
| `MAX_TOOL_ROUNDS_TRIAGE`                     | 32                                                                                                                                                              |
| `MAX_TOOL_ROUNDS_VERIFICATION`               | 32                                                                                                                                                              |
| `MAX_ESCALATED_VERIFICATION_INVENTORY`       | 10 oldest open findings re-checked by an escalated verification attempt; the rest waits for a later run                                                         |
| `VERIFICATION_OBJECTION_ANSWER_MAX_CHARS`    | 800 characters in one objection answer body. Not an environment variable.                                                                                       |
| `VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN` | 8 oldest finding objections answered in one verification run. Not an environment variable.                                                                      |
| `MAX_TRIAGE_FIXES_PER_RUN`                   | 10                                                                                                                                                              |
| `MAX_ASK_TOOL_ROUNDS`                        | 12                                                                                                                                                              |
| `MAX_ASK_FINALIZE_ROUNDS`                    | 2                                                                                                                                                               |
| `SESSION_CACHE_ID_MAX_LENGTH`                | 64. OpenAI-style `prompt_cache_key` clamp for Pi session ids                                                                                                    |
| `SESSION_TURN_RETRY_MAX`                     | 1. Core `runAgentLoopContinue` after a retryable assistant error with no admitted tool from that turn                                                           |
| `SESSION_TURN_RETRY_BASE_DELAY_MS`           | 250. base delay before the first turn retry; doubles on each later retry                                                                                        |
| `SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS`       | 65536 UTF-16 code units of encoded arguments per tool call                                                                                                      |
| `SESSION_OVERFLOW_COMPACT_MAX`               | 1. compact-and-continue after a context-overflow assistant error; a second overflow is terminal                                                                 |
| `SPECIALIST_REPEAT_NUDGE_AT`                 | 3 identical tool-call results in a specialist session. The next specialist request carries one nudge                                                            |
| `SPECIALIST_REPEAT_STOP_AT`                  | 6 identical tool-call results in a specialist session. That specialist's turn ends and a submitted report is kept. Other specialists continue                   |
| `VALIDATION_REPAIR_ROUNDS`                   | 3. In a review, the brief and summary repairs stop early when a repair send fails twice at the provider.                                                        |
| `SUBMIT_ONLY_MAX_TOOL_ROUNDS`                | 2 per submit-only turn (repair, synthesis, summary recovery, CI summary, policy judge); not scaled by escalation                                                |
| `PUBLISH_RECOVERY_ROUNDS`                    | 2 summary recovery sends                                                                                                                                        |
| `ReviewValidationFailureKind`                | Validation failure metric categories                                                                                                                            |
| `ReviewPhase`                                | Review metric categories                                                                                                                                        |

#### Tool call argument limits

The worker checks streamed argument deltas and the JSON encoding of final tool arguments. If either exceeds the per-call limit, the worker stops the provider request before tools run, logs `tool_call_arguments_exceeded`, and retries the turn only if its shared retry budget remains. Provider usage reported before the cutoff still counts.

Workspace read-only tools are exposed directly to the model (parallel by default); mutation and terminal submit tools run sequentially.

### Description

Writing policy is computed once per description run from workspace size stats (`fileCount`, `totalChanges`, truncated). It sets **body scale** (bullet range, words per bullet, technical depth) and **map mode** together. Prompt prose lives in `src/agent/description/`; numeric limits stay here.

| Symbol                                    | Default / role                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `MAX_TOOL_ROUNDS_DESCRIBE`                | 16 evidence rounds, followed by a request that offers only `submitDescription`                     |
| `DESCRIPTION_MAP_OMIT_MAX_FILES`          | 5. S body scale + omit map when at or under this file count (and line-change bound, not truncated) |
| `DESCRIPTION_MAP_OMIT_MAX_LINE_CHANGES`   | 300. S body scale + omit map when under this total line changes                                    |
| `DESCRIPTION_MAP_MAX_ENTRIES`             | 5. publish cap for review-map `prFiles`                                                            |
| `MAX_DESCRIPTION_PAYLOAD_PR_FILES`        | 20. schema ceiling so enforce can cap-and-publish                                                  |
| `DESCRIPTION_BODY_M_MAX_FILES`            | 20. M body scale upper file bound; above becomes L                                                 |
| `DESCRIPTION_BODY_M_MAX_LINE_CHANGES`     | 1500. M body scale upper line-change bound; at or above becomes L                                  |
| `DESCRIPTION_BODY_S_BULLET_MIN` / `_MAX`  | 2 / 5                                                                                              |
| `DESCRIPTION_BODY_S_MAX_WORDS_PER_BULLET` | 25                                                                                                 |
| `DESCRIPTION_BODY_M_BULLET_MIN` / `_MAX`  | 4 / 8                                                                                              |
| `DESCRIPTION_BODY_M_MAX_WORDS_PER_BULLET` | 30                                                                                                 |
| `DESCRIPTION_BODY_L_BULLET_MIN` / `_MAX`  | 6 / 12                                                                                             |
| `DESCRIPTION_BODY_L_MAX_WORDS_PER_BULLET` | 35                                                                                                 |
| `DESCRIPTION_AGENT_BODY_BEGIN` / `_END`   | HTML markers wrapping the agent description block in the PR body                                   |
| `DESCRIPTION_AGENT_HEADER`                | `## PR Agent Description`                                                                          |
| `DESCRIPTION_REVIEW_MAP_HEADING`          | `### Review map`                                                                                   |

When a description turn uses all its evidence rounds, the next model request offers only `submitDescription`. The worker also blocks workspace calls at that point. Each nudge or validation repair starts a new turn with `SUBMIT_ONLY_MAX_TOOL_ROUNDS` evidence rounds and the same handoff. The model gets two submission attempts within the turn, and a blocked workspace call uses one.

### Triage

| Symbol                               | Default / role                                      |
| ------------------------------------ | --------------------------------------------------- |
| `TRIAGE_SUMMARY_SENTINEL`            | `## PR Agent Triage`                                |
| `TRIAGE_PREVIEW_SENTINEL`            | `## PR Agent Triage Preview`                        |
| `TRIAGE_UNKNOWN_SUBCOMMAND`          | unknown `/triage` subcommand ack                    |
| `TRIAGE_INVALID_EXCLUDE`             | `/triage all exclude` missing or non-digit ids ack  |
| `TRIAGE_BULK_REQUIRES_PREVIEW`       | `/triage all` without a preview on this PR          |
| `TRIAGE_BULK_PREVIEW_STALE`          | `/triage all` after the head moved since preview    |
| `TRIAGE_BULK_PARTIAL_NOTICE`         | bulk report notice when some findings failed        |
| `TRIAGE_ALREADY_IN_PROGRESS`         | duplicate `/triage` ack text                        |
| `TRIAGE_FAILURE_MESSAGE`             | terminal failure PR comment                         |
| `TRIAGE_NO_ELIGIBLE_FINDINGS`        | no triage-eligible unresolved findings report text  |
| `TRIAGE_THREAD_NOT_ELIGIBLE`         | scoped thread not in inventory ack/report text      |
| `TRIAGE_FULL_RUN_IN_PROGRESS`        | thread `/triage` while full-PR triage active ack    |
| `TRIAGE_INLINE_USAGE_HINT`           | top-level inline `/triage` usage hint               |
| `TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED` | resolved-only inventory report text                 |
| `TRIAGE_FORK_PR_NOTICE`              | fork PR report-only text                            |
| `TRIAGE_STALE_HEAD_NOTICE`           | stale push report text                              |
| `TRIAGE_THREAD_RESOLUTION_NOTICE`    | missing thread mapping report text                  |
| `TRIAGE_VALIDATION_REPAIR_ROUNDS`    | 3                                                   |
| `TRIAGE_PRE_SUBMIT_NUDGE_ROUNDS`     | 2                                                   |
| `MAX_TRIAGE_FINDINGS`                | 128                                                 |
| `TRIAGE_VERDICT_EVIDENCE_MAX_CHARS`  | 500                                                 |
| `TRIAGE_SKIP_REASON_MAX_CHARS`       | 300                                                 |
| `TRIAGE_COMMIT_SUBJECT_MAX_CHARS`    | 50                                                  |
| `TRIAGE_COMMIT_TYPES`                | feat, fix, refactor, docs, test, chore, style, perf |
| `TRIAGE_COMMIT_BODY_MAX_BULLETS`     | 5                                                   |
| `TRIAGE_COMMIT_MAX_FILES`            | 20                                                  |
| `TRIAGE_MAX_COMMIT_DIFF_LINES`       | 200                                                 |
| `TRIAGE_NEW_FILE_MAX_BYTES`          | 32768                                               |

### Ask safety

`MAX_ASK_THREAD_TRANSCRIPT_CHARS` is the character ceiling for the shared ask and verification discussion block.

| Symbol                            | Default                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_ASK_QUESTION_CHARS`          | 8192                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MAX_ASK_THREAD_TRANSCRIPT_CHARS` | 24000                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ASK_META_REFUSAL`                | meta-probe reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BOT_META_PATTERNS`               | regex set                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `BOT_SECRET_PATTERNS`             | outbound redaction for auth headers, provider keys, JWTs, and secret-shaped tokens                                                                                                                                                                                                                                                                                                                                                                                                |
| `SENSITIVE_PATH_PATTERNS`         | shared sensitive-path policy for ask reads, verification reads, diffs, and search, and triage reads, search, writes, staging, and commits                                                                                                                                                                                                                                                                                                                                         |
| `TRIAGE_CONTROL_PATH_PATTERNS`    | control-plane paths, including every `.jsonc` file at any depth and case, blocked by triage workspace reads, search, writes, staging, and commits, and by verification reads, diffs, and search except read-only verification access to relevant `.github/workflows/*.yml`, `.github/workflows/*.yaml`, `Dockerfile`, and `Dockerfile.*` paths in the pull request changed-file or finding inventory (sensitive paths stay blocked). Lives in `src/agent/triage/triagePolicy.ts`. |

### GitHub API

| Symbol                                    | Default                                          |
| ----------------------------------------- | ------------------------------------------------ |
| `TOKEN_FRESHNESS_BUFFER_MS`               | 60000                                            |
| `INSTALLATION_TOKEN_FALLBACK_TTL_MS`      | 1h                                               |
| `PRIMARY_RATE_LIMIT_MAX_RETRIES`          | 2                                                |
| `SECONDARY_RATE_LIMIT_MAX_RETRIES`        | 3                                                |
| `SHARED_RATE_LIMIT_CIRCUIT_COOLDOWN_MS`   | 60000                                            |
| `GITHUB_PULL_REQUEST_FILES_API_MAX_FILES` | 3000                                             |
| `COMMENTS_PAGE_SIZE`                      | 100                                              |
| `COMMENT_PAGINATION_MAX_PAGES`            | 20                                               |
| `CHECK_RUNS_PAGE_SIZE`                    | 100                                              |
| `CHECK_RUNS_MAX_PAGES`                    | 5                                                |
| `PR_COMMITS_PAGE_SIZE`                    | 100                                              |
| `PR_COMMITS_MAX_PAGES`                    | 20                                               |
| `GITHUB_REACTION_EYES`                    | eyes                                             |
| `GITHUB_REACTION_PLUS_ONE`                | +1                                               |
| `GITHUB_REACTION_MINUS_ONE`               | -1                                               |
| `GITHUB_INT32_ID_MAX`                     | 2147483647 (PR numbers; Postgres integer)        |
| `GITHUB_SAFE_ID_MAX`                      | 9007199254740991 (installation/comment/user ids) |
| `GITHUB_LOGIN_MAX_CHARS`                  | 39                                               |
| `GITHUB_REPO_NAME_MAX_CHARS`              | 100                                              |
| `GITHUB_SHA_MAX_CHARS`                    | 64                                               |

### Local PR workspace

| Symbol                                           | Default                |
| ------------------------------------------------ | ---------------------- |
| `LOCAL_WORKSPACE_GREP_CONCURRENCY`               | 4                      |
| `LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE`       | 256                    |
| `LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY`          | 32                     |
| `PR_REPOSITORY_VIEW_RELEASE_GRACE_MS`            | 60000                  |
| `LOCAL_WORKSPACE_CLONE_TIMEOUT_MS`               | 60000                  |
| `LOCAL_WORKSPACE_FETCH_TIMEOUT_MS`               | 60000                  |
| `LOCAL_WORKSPACE_FETCH_LOW_SPEED_LIMIT_BYTES`    | 1000                   |
| `LOCAL_WORKSPACE_FETCH_LOW_SPEED_TIME_SECONDS`   | 20                     |
| `LOCAL_WORKSPACE_GIT_KILL_GRACE_MS`              | 2000                   |
| `LOCAL_WORKSPACE_GIT_KILL_CONFIRM_MS`            | 1000                   |
| `LOCAL_WORKSPACE_GIT_GROUP_POLL_MS`              | 50                     |
| `LOCAL_WORKSPACE_OBJECT_STORE_CAP_POLL_MS`       | 25                     |
| `LOCAL_WORKSPACE_GIT_MAX_BUFFER_BYTES`           | 20971520               |
| `LOCAL_WORKSPACE_GIT_STDERR_DIAGNOSTIC_CHARS`    | 1000                   |
| `LOCAL_WORKSPACE_SEARCH_MAX_FILES`               | 500                    |
| `LOCAL_WORKSPACE_MAX_FILE_BYTES`                 | 1000000                |
| `LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES`         | 50000000               |
| `LOCAL_WORKSPACE_SEARCH_MAX_TERMS`               | 8                      |
| `LOCAL_WORKSPACE_SEARCH_TERM_MAX_MATCHES`        | 200                    |
| `LOCAL_WORKSPACE_MAX_DIFF_BYTES`                 | 5000000                |
| `LOCAL_WORKSPACE_READ_RESPONSE_BYTES`            | 128000                 |
| `LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS`       | 2000                   |
| `LOCAL_WORKSPACE_DIFF_RESPONSE_BYTES`            | 256000                 |
| `LOCAL_WORKSPACE_MIN_FREE_SPACE_BYTES`           | 500000000              |
| `LOCAL_WORKSPACE_MAX_FETCH_BYTES`                | 2147483648             |
| `LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB`         | 1000000                |
| `LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS`      | 3600                   |
| `LOCAL_WORKSPACE_SYMBOL_INDEX_BUILD_TIMEOUT_MS`  | 5000                   |
| `LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_SYMBOLS`       | 50000                  |
| `LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS`       | 50                     |
| `LOCAL_WORKSPACE_SYMBOL_INDEX_READ_CONCURRENCY`  | 16                     |
| `LOCAL_WORKSPACE_READ_MAX_PATH_SUGGESTIONS`      | 5                      |
| `LOCAL_WORKSPACE_PATH_SUGGESTION_MIN_SIMILARITY` | 0.6                    |
| `READ_SPILL_FILENAME_PREFIX`                     | `pr-agent-read-spill-` |

`LOCAL_WORKSPACE_MAX_FETCH_BYTES` is enforced while workspace Git commands write objects, including temporary object-transfer files and lazy blob backfill, not only after checkout. The object-store scanner polls at `LOCAL_WORKSPACE_OBJECT_STORE_CAP_POLL_MS`; when allocated object-store bytes cross the cap, the worker terminates the Git process group and reports `pr_workspace.fetch_too_large`. The same total ceiling applies to read-only full and sparse checkouts, base-policy object fetches, writable triage checkouts, and later pinned Git object reads. A full-checkout cap hit may use the existing sparse fallback once, unless a changed path cannot be encoded as a sparse pattern; a sparse cap hit is terminal.

Workspace content searches run `git grep` and path discovery uses an in-process fuzzy path scorer over tracked files. Both apply `LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES` to the result and the tool `maxResults` after parse. A buffer cut returns partial results with `truncated: true`, not proof of absence. Those limits do not use Git 2.40 `--max-count`. Debian bookworm Git 2.39.x in the application image is enough.

### Removed settings

`CODE_INDEX_MODE`, `CODE_INDEX_WAIT_MS`, and `CODE_INDEX_RETENTION_SECONDS` are not settings.

### Postgres pool

`POSTGRES_LOCK_TIMEOUT_MS` also bounds waits on slash conflict rows held through
intake commit. A timeout remains a real intake failure (`503` and redelivery),
not an already-in-progress acknowledgement. No timeout defaults change.

Lost-running recovery alone uses transaction-local 1,000 ms statement and
idle-in-transaction limits. Its locks use NOWAIT; contention or protected-query
cancellation leaves the candidate unchanged for a later pass. These private
limits do not change the pool defaults below or add an environment setting.

| Symbol                                           | Default | Role                                                                                                           |
| ------------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_POOL_MAX`                              | 10      | app pool size                                                                                                  |
| `PG_BOSS_POOL_MAX_WEB`                           | 4       | pg-boss pool size for `ROLE=web`                                                                               |
| `PG_BOSS_POOL_MAX_WORKER`                        | 8       | pg-boss pool size for `ROLE=worker`                                                                            |
| `POSTGRES_IDLE_TIMEOUT_MS`                       | 30000   | idle client reap                                                                                               |
| `POSTGRES_CONNECTION_TIMEOUT_MS`                 | 5000    | connect timeout                                                                                                |
| `POSTGRES_STATEMENT_TIMEOUT_MS`                  | 60000   | per-statement timeout                                                                                          |
| `POSTGRES_KEEPALIVE_INITIAL_DELAY_MS`            | 10000   | TCP keepalive initial delay                                                                                    |
| `POSTGRES_LOCK_TIMEOUT_MS`                       | 10000   | per-statement lock acquisition timeout                                                                         |
| `POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS`        | 60000   | idle-in-transaction session timeout                                                                            |
| `POSTGRES_MIGRATION_LOCK_WAIT_TIMEOUT_MS`        | 300000  | non-blocking advisory-lock acquisition deadline for startup schema migrations                                  |
| `POSTGRES_ADVISORY_LOCK_POLL_BASE_MS`            | 250     | initial backoff between non-blocking `pg_try_advisory_lock` probes outside transactions                        |
| `POSTGRES_ADVISORY_LOCK_POLL_MAX_MS`             | 2000    | maximum backoff between `pg_try_advisory_lock` probes                                                          |
| `POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS` | 0       | session `statement_timeout` during concurrent index creation, removal, and invalid-index recovery (disabled)   |
| `POSTGRES_INDEX_CLEANUP_TIMEOUT_MS`              | 10000   | bounded `statement_timeout` for best-effort cleanup after a failed concurrent index build                      |
| `POSTGRES_METADATA_LOCK_TIMEOUT_MS`              | 2000    | bounded `lock_timeout` for best-effort cleanup and pg-boss partition metadata steps                            |
| `POSTGRES_METADATA_LOCK_RETRIES`                 | 5       | bounded retries for SQLSTATE `55P03` on pg-boss `ON ONLY` parent creation and `ATTACH PARTITION`               |
| `POSTGRES_METADATA_LOCK_RETRY_BASE_DELAY_MS`     | 250     | initial exponential backoff delay for pg-boss metadata lock retries                                            |
| `PG_BOSS_EVENT_LOG_WINDOW_MS`                    | 60000   | one pg-boss error/warning log per key per window; repeats are counted                                          |
| `PG_BOSS_EVENT_GATE_MAX_KEYS`                    | 256     | maximum tracked deduplication keys in the pg-boss event log gate                                               |
| `QUEUE_DIAGNOSTICS_INTERVAL_MS`                  | 60000   | interval between periodic worker queue diagnostics sweeps                                                      |
| `QUEUE_DIAGNOSTICS_QUEUED_WARN_THRESHOLD`        | 10      | per-queue queued count that triggers a queue depth warning                                                     |
| `QUEUE_DIAGNOSTICS_DEFERRED_WARN_THRESHOLD`      | 10      | per-queue deferred count that triggers a queue depth warning                                                   |
| `QUEUE_DIAGNOSTICS_OLDEST_RUNNING_WARN_MS`       | 300000  | oldest running work item age that triggers a warning                                                           |
| `QUEUE_DIAGNOSTICS_DEAD_LETTER_CAUSE_LIMIT`      | 5       | most recent distinct failure messages listed per dead-letter queue in its warning                              |
| `GITHUB_RATE_LIMIT_HEADROOM_WARN_RATIO`          | 0.1     | remaining GitHub rate-limit ratio below which a headroom warning logs                                          |
| `WIDE_EVENTS_HIGH_WATER_RATIO`                   | 0.8     | fraction of `LOG_MAX_WIDE_EVENTS` that triggers a high-water warning                                           |
| `CACHE_HIT_DROP_BASELINE`                        | 0.5     | minimum previous-turn prompt cache hit rate before drop warnings apply                                         |
| `CACHE_HIT_DROP_DELTA`                           | 0.3     | prompt cache hit-rate drop between consecutive turns that triggers a warning                                   |
| `TIMEOUT_WARN_RATIO`                             | 0.75    | fraction of idle or wall-clock session timeout that triggers an approaching-timeout warning                    |
| `CONTEXT_SATURATION_WARN_RATIO`                  | 0.75    | fraction of effective context window that triggers a saturation warning                                        |
| `CODEMODE_NESTED_WARN_AT`                        | 48      | nested codemode host-call count that triggers a warning                                                        |
| `TRACE_QUEUE_HIGH_WATER_RATIO`                   | 0.75    | fraction of trace queue capacity that triggers a high-water warning                                            |
| `TRACE_QUEUE_HIGH_WATER_RESET_RATIO`             | 0.5     | fraction of trace queue capacity below which the high-water warning re-arms                                    |
| `WEBHOOK_LATENCY_WARN_RATIO`                     | 0.75    | fraction of webhook response budget that triggers an intake latency warning                                    |
| `LOCAL_WORKSPACE_FETCH_SLOW_WARN_RATIO`          | 0.75    | fraction of local workspace fetch timeout that triggers a slow-fetch warning                                   |
| `WORKSPACE_FREE_SPACE_WARN_HEADROOM_RATIO`       | 0.25    | extra free-space headroom fraction above the required minimum before a low-space warning logs                  |
| `LEASE_SLOW_RENEWAL_INTERVAL_RATIO`              | 0.5     | fraction of PR actor lease renewal interval that caps the slow-renewal warning threshold                       |
| `LEASE_SLOW_RENEWAL_TTL_RATIO`                   | 0.1     | fraction of PR actor lease TTL that caps the slow-renewal warning threshold                                    |
| `SHUTDOWN_SETTLE_TIMEOUT_MS`                     | 5000    | wait for in-flight queue handlers after pg-boss drain; also the extra durable-work-only window that follows it |
| `ANALYTICS_SHUTDOWN_TIMEOUT_MS`                  | 5000    | PostHog flush bound during shutdown; on the worker it runs concurrently with the durable dispatch window       |
| `LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS`               | 3000    | wait for the last log lines to reach PostHog, after everything else has closed                                 |
| `LOG_SHIPPING_MAX_REQUEST_BYTES`                 | 1500000 | largest log request to PostHog, which rejects bodies over 2 MiB; a larger single line stays on the host        |
| `LOG_SHIPPING_MAX_QUEUED_LINES`                  | 1000    | most log lines that wait in memory for PostHog; a full queue leaves new lines on the host only                 |
| `LOG_SHIPPING_MAX_QUEUED_BYTES`                  | 8388608 | most memory those lines may take, counted as their largest possible request size                               |

### Other

The `SLASH_*` rows below live in `src/agentWork/intake/slashIntake.ts`.
The `MIGRATIONS_DIR_NAME` and `MIGRATION_ADVISORY_LOCK_KEY` rows live in
`src/db/migrations.ts`, and `MAX_PARTITION_RECONCILE_PASSES` lives in
`src/agentWork/boss.ts`. Those are private owner settings, not barrel exports.

| Symbol                                              | Role                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `MAX_LOG_MESSAGE_LEN`                               | 2000                                                                            |
| `MAX_LOG_REDACTION_SCAN_LEN`                        | 8000                                                                            |
| `SLASH_HELP_BODY`                                   | `/help` text                                                                    |
| `SLASH_CANCEL_NONE_BODY` / `SLASH_CANCEL_DONE_BODY` | `/cancel` ack replies when no review is active / after cancel                   |
| `SLASH_REVIEW_ALREADY_IN_PROGRESS_BODY`             | `/review` ack reply when a run is already active                                |
| `SLASH_VERIFY_ALREADY_IN_PROGRESS_BODY`             | `/verify` ack reply when a run is already active                                |
| `SLASH_REVIEW_FORCE_RESTARTED_BODY`                 | `/review force` ack reply after a force restart                                 |
| `MIGRATIONS_DIR_NAME`                               | `migrations`                                                                    |
| `MIGRATION_ADVISORY_LOCK_KEY`                       | runMigrations cross-process lock (`4785219`, polled via `pg_try_advisory_lock`) |
| `PG_BOSS_INDEX_ADVISORY_LOCK_KEY`                   | pg-boss index startup lock (`4785220`, polled via `pg_try_advisory_lock`)       |
| `MAX_PARTITION_RECONCILE_PASSES`                    | 3 (bounded pg-boss partition index reconciliation passes at startup)            |
| `GITHUB_WEBHOOK_RESPONSE_MARGIN_MS`                 | 2000ms margin before GitHub's webhook timeout                                   |
| `WEBHOOK_MAX_BODY_BYTES`                            | 25000000 (GitHub payload cap)                                                   |
| `WEBHOOK_TIMEOUT_MS`                                | 10000 (intake 503 budget)                                                       |
| `LOG_MAX_WIDE_EVENTS`                               | 128                                                                             |
| `HEALTH_DB_PING_TIMEOUT_MS`                         | 2000 (`/ready` Postgres ping budget)                                            |

Prompt prose lives in `src/prompts/` (`shared.ts`, `orchestratorPrompt.ts`, `specialistPrompts.ts`, `featurePrompts.ts`).

Private specialist orchestration constants (not exported from `src/settings/`): `INITIAL_JITTER_MAX_MS` (`0`) and `RETRY_BACKOFF_BASE_MS` (`500`) live in `src/review/orchestrator/specialistRun.ts`.

### Removed session snapshot settings

`AGENT_RESUME_SNAPSHOT_KEY` and `AGENT_RESUME_SNAPSHOT_MARGIN_SECONDS` are ignored.
Sessions run in memory. Durable work, operation intents, and publish records
still own retries and publication recovery. Migration 036 drops the unread
agent checkpoint and session snapshot tables. Migration 037 added
`review_run_artifacts`, which remains in the schema for compatibility and is
cascaded by retention, though workers no longer read or write it.
