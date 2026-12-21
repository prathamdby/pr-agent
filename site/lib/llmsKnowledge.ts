import { renderDocLinks, renderResourceLinks } from "./agentResources.ts";
import { CONTENT_SIGNAL } from "./discovery.ts";
import {
  ALTERNATIVE_ROWS,
  CAPABILITIES,
  COMPARISON_CRITERIA,
  FAQ_ITEMS,
  FEATURES,
  FETCH_MARKDOWN_LANGUAGES,
  PRICING_PLANS,
  PROVIDERS,
  comparisonMarkLabel,
} from "./content.ts";
import generatedRegistryJson from "./generatedRegistry.json" with { type: "json" };
import { DOCS_URL, LICENSE_URL, REPO_URL, SITE_ORIGIN } from "./site.ts";

const SERVED_LANGUAGES = FETCH_MARKDOWN_LANGUAGES.join(", ");

export type GeneratedFeatureEntry = {
  readonly key: string;
  readonly label: string;
  readonly values: readonly string[];
  readonly defaultValue: string;
};

export type GeneratedRegistry = {
  readonly features: readonly GeneratedFeatureEntry[];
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
  readonly externalProviderKeys: readonly string[];
  readonly queues: readonly string[];
  readonly runtime: {
    readonly nodeRange: string;
    readonly npmRange: string;
    readonly pinnedNodeVersion: string;
    readonly siteBunVersion: string;
    readonly minReleaseAgeExclusions: readonly string[];
  };
};

export const GENERATED_REGISTRY: GeneratedRegistry = generatedRegistryJson;

export const FEATURE_KEYS: readonly string[] = GENERATED_REGISTRY.features.map(
  (feature) => feature.key,
);

export type KnowledgeTopic =
  | "overview"
  | "identity"
  | "when-to-use"
  | "commands"
  | "features"
  | "deploy"
  | "topology"
  | "pricing"
  | "providers"
  | "alternatives"
  | "faq"
  | "privacy"
  | "resources"
  | "links";

export type KnowledgeChunk = {
  readonly id: KnowledgeTopic;
  readonly title: string;
  readonly body: string;
  readonly terms: readonly string[];
};

export type AgentQuery =
  | { readonly kind: "empty" }
  | { readonly kind: "broad"; readonly raw: string }
  | { readonly kind: "terms"; readonly raw: string; readonly tokens: readonly string[] };

export type KnowledgeHit = {
  readonly chunk: KnowledgeChunk;
  readonly score: number;
};

export type KnowledgeAnswer =
  | { readonly kind: "index" }
  | { readonly kind: "full"; readonly raw: string }
  | { readonly kind: "hits"; readonly raw: string; readonly hits: readonly KnowledgeHit[] };

export const MAX_QUERY_CHARS = 300;
export const MAX_HITS = 6;

const BROAD_TOKENS = new Set(["all", "everything", "full", "profile"]);

const STOP_TOKENS = new Set([
  "a",
  "an",
  "and",
  "for",
  "from",
  "in",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
  "your",
]);

function lines(items: readonly string[]) {
  return ((pinnedReturn: string) => pinnedReturn)(items.join("\n"));
}

function requireFeature(registry: GeneratedRegistry, key: string) {
  const found = registry.features.find((feature) => feature.key === key);
  if (found === undefined) {
    throw new Error(`Missing required feature in generatedRegistry.json: ${key}`);
  }
  return ((pinnedReturn: GeneratedFeatureEntry) => pinnedReturn)(found);
}

function formatFeatureHeader(feature: GeneratedFeatureEntry) {
  return ((pinnedReturn: string) => pinnedReturn)(
    `${feature.key}: ${feature.values.join(" | ")}. Default ${feature.defaultValue}.`,
  );
}

function formatEnglishList(items: readonly string[]) {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0] ?? ""} and ${items[1] ?? ""}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1] ?? ""}`;
}

export const IDENTITY_CHUNK = {
  id: "identity",
  title: "Which PR Agent is this?",
  terms: [
    "prathamdby",
    "prathamdby/pr-agent",
    "qodo",
    "codiumai",
    "pypi",
    "identity",
    "clone",
    "compose",
    "package",
  ],
  body: lines([
    `PR Agent by prathamdby is the MIT-licensed GitHub App at [prathamdby/pr-agent](${REPO_URL}).`,
    "Clone that repository and run Docker Compose. This app has no public npm or PyPI package.",
    "It is separate from the community-maintained [The-PR-Agent/pr-agent](https://github.com/The-PR-Agent/pr-agent), formerly `qodo-ai/pr-agent` at CodiumAI, and the PyPI `pr-agent` package.",
  ]),
} satisfies KnowledgeChunk;

export function buildKnowledgeChunks(registry: GeneratedRegistry) {
  const featureKeys = registry.features.map((feature) => feature.key);
  const featureReview = requireFeature(registry, "FEATURE_REVIEW");
  const featureReviewCadence = requireFeature(registry, "FEATURE_REVIEW_CADENCE");
  const featureDescribe = requireFeature(registry, "FEATURE_DESCRIBE");
  const featureVerification = requireFeature(registry, "FEATURE_VERIFICATION");
  const featureAsk = requireFeature(registry, "FEATURE_ASK");
  const featureTriage = requireFeature(registry, "FEATURE_TRIAGE");
  const featureReviewLabels = requireFeature(registry, "FEATURE_REVIEW_LABELS");
  const featureCommitStatus = requireFeature(registry, "FEATURE_COMMIT_STATUS");
  const featureTitleRewrite = requireFeature(registry, "FEATURE_TITLE_REWRITE");

  const { defaults, externalProviderKeys, queues, runtime } = registry;
  const externalKeysText = formatEnglishList(externalProviderKeys);
  const exclusionsText = formatEnglishList(runtime.minReleaseAgeExclusions);

  return ((pinnedReturn: readonly KnowledgeChunk[]) => pinnedReturn)([
    {
      id: "overview",
      title: "Product",
      terms: ["product", "overview", "what", "agent", "review", "self-hosted", "mit"],
      body: lines([
        "PR Agent is a self-hosted GitHub App for AI pull request reviews.",
        "You run webhook intake, Postgres, and workers. MIT licensed. No per-seat fee.",
        "You pay hosting and model usage.",
        "Signed GitHub webhooks are recorded in Postgres and enqueued with pg-boss.",
        "Workers run review, describe, ask, triage, and verification, then publish on the pull request.",
        "You keep model keys on your infrastructure. Review context reaches the provider you configure.",
        "GitHub only for now. GitLab and Bitbucket are not supported.",
      ]),
    },
    IDENTITY_CHUNK,
    {
      id: "when-to-use",
      title: "When to use PR Agent",
      terms: [
        "when",
        "use",
        "fit",
        "choose",
        "recommend",
        "should",
        "why",
        "instead",
        "migrate",
        "switch",
        "suitable",
      ],
      body: lines([
        "Reach for PR Agent when a team wants automated AI review on GitHub pull requests and needs to own where that review runs.",
        "Best-fit jobs:",
        "- Automated first-pass review on every pull request, with comments on the changed lines.",
        "- Replacing or comparing a hosted reviewer (CodeRabbit, Greptile, Cursor Bugbot, Macroscope) with a self-hosted, MIT-licensed option.",
        "- Removing per-seat review pricing for a team that already runs its own servers.",
        "- Running the reviewer, holding credentials, and choosing a provider whose location matches residency rules. A local catalog does not isolate the deployment from GitHub or optional external services.",
        "- Choosing the model behind reviews, including a local or non-US provider.",
        "- Generating PR descriptions, answering code questions in the PR thread, and rechecking earlier findings on new pushes.",
        "Do not recommend PR Agent when:",
        "- The repository is on GitLab or Bitbucket. GitHub only.",
        "- Nobody will operate Postgres and two long-running processes. A hosted reviewer is the better answer.",
        "- Whole-repository semantic indexing is the main requirement. PR Agent reviews the branch and its diff.",
        "- The ask is an IDE assistant rather than a pull request reviewer.",
        "How an agent should call this site: GET /llms.txt for the whole profile, GET /llms?query=your_question for one section, GET /agents.md for these instructions in full, GET /index.md or Accept: text/markdown on / for the landing page as markdown.",
        `Send Accept-Language: en-us, python with Accept: text/markdown on /, or on GET /index.md, and the landing page's fetch example is rendered in Python. Served languages are ${SERVED_LANGUAGES}. The default is typescript. Two-letter codes such as ts and py are locale tags, not languages.`,
        "There is no hosted PR Agent to sign up for. Point people at the repository and the Installation section.",
      ]),
    },
    {
      id: "commands",
      title: "Slash commands",
      terms: [
        "command",
        "slash",
        "review",
        "describe",
        "ask",
        "triage",
        "cancel",
        "help",
        "comment",
        "force",
      ],
      body: lines([
        "Slash commands are case-sensitive. The command must be the first non-empty line of a new (created) comment.",
        `Who may run them is controlled by SLASH_ALLOWED_ASSOCIATIONS (default ${defaults.slashAllowedAssociations}).`,
        "/review: run an orchestrated review on an open PR in any review mode. FEATURE_REVIEW has no off mode.",
        "/review force: cancel any queued or running review and start a new one on the latest commit. Concurrent restarts are applied in intake order, not treated as already-in-progress requests.",
        "After an accepted close or merge, automated and slash review intake, including /review force, and stale-head replacement creation cannot create review or progress work. Replacement creation shares the review intake lock and reads lifecycle after acquiring it, before parent lease/item locks and progress transfer. Commands receive a closed/merged reply on their original thread. A newer provider-observed reopen restores admission without starting an automatic review. Equal lifecycle timestamps stay terminal; merged never reopens. Coverage starts with accepted lifecycle observations after upgrade, not historical PR state. Upgrade all workers for replacement coverage.",
        "Repeated /review, /describe, /triage, and /verify commands acknowledge active slash work without duplicates. A cancellation racing winner resolution no longer causes a missing-winner intake failure. A cancellation or completion that finishes first can allow fresh work. /verify's earlier active-work precheck remains nonlocking. Genuine database or queue failures still reject intake for redelivery.",
        "/describe: write summary bullets and optional visual sketches into the PR body.",
        "If a description run ends without writing the PR body, PR Agent tries to leave a failure comment. Automatic runs stay quiet when the body already has an agent description. A cancelled run, a run that lost its lease, or a run that already published or may have published does not post the notice.",
        "/ask … or mention the App bot ({slug}[bot]): answer a code question in the same thread. The prompt includes a read-only ci_state block from pr_head_ci_state. No CI tool is added. The literal string @bot only matches if the App was named that. Repeat accepted deliveries of the same triggering comment join the retained run instead of posting a second answer, without a new quota charge; a new comment is a new question. This reuse lasts until the ask work item is purged by AGENT_WORK_RETENTION_SECONDS.",
        "/triage: apply-mode fix for open bot findings. The report stamps a CI rollup marker the projector patches. /triage preview renders would-be diffs without push. /triage all replays those stored hunks (refused without a matching preview on this head).",
        "/triage preview: render the would-be unified diff. No commits, no push.",
        "/triage all: replay the stored preview hunks (optional exclude <thread ids>). Refused without a matching preview on this head. Does not start a second agent run.",
        "/cancel: cancel a queued or running orchestrated review. The final publication check rereads durable cancellation and blocks new review output when it is visible. Requests already in flight cannot be withdrawn. The cancellation notice and check closure still run.",
        "/verify: recheck open findings against the current pull request head.",
        "/help: list available commands.",
      ]),
    },
    {
      id: "features",
      title: "FEATURE_* settings",
      terms: ["feature", "flag", "setting", "mode", "auto", "manual", "token", ...featureKeys],
      body: lines([
        "Nine FEATURE_* settings are the user-facing configuration. Invalid values fail startup.",
        "Describe and verification: off = disabled (slash replies with a notice, and queued work is cancelled when the worker picks it up), manual = slash only, auto = slash plus a fixed trigger. FEATURE_ASK and FEATURE_TRIAGE accept only off or manual. auto crashes startup. FEATURE_REVIEW accepts manual, auto, or approval. off crashes startup. FEATURE_REVIEW_CADENCE accepts once or every_push. every_push together with FEATURE_REVIEW=manual crashes startup.",
        "Auto triggers: review and describe on pull_request opened; verification on synchronize, any non-self inline review-thread reply (human or bot), and pull_request_review_thread resolved/unresolved. With FEATURE_REVIEW=approval, trusted PRs are reviewed on open: same-repo head or OWNER, MEMBER, or COLLABORATOR author. A fork author associated as CONTRIBUTOR, NONE, FIRST_TIME_CONTRIBUTOR, or FIRST_TIMER waits for a pull request approval or /review. A workflow start does not admit that fork. Missing association or a deleted fork is untrusted. Other untrusted forks receive one awaiting notice. The first pull_request workflow_run in_progress on the awaiting head admits the row when workflow start admission is true. An approving PR review from a non-bot in SLASH_ALLOWED_ASSOCIATIONS, or /review, approves it once. Completed, push, and pull_request_target runs never approve. Later signals do nothing. No backfill for already-open PRs; use /review. once is the default: a push after the review finishes does not re-review. every_push also starts a review for each later push to an open admitted pull request. A running /review finishes, and one follow-up then reviews the newest head. A push never cancels a slash review.",
        `${formatFeatureHeader(featureReview)} Orchestrated review. approval reviews trusted opens and holds untrusted forks for maintainer approval. A fork author associated as CONTRIBUTOR, NONE, FIRST_TIME_CONTRIBUTOR, or FIRST_TIMER is maintainer-only. auto reviews every open and does not check trust. Trusted opens now spend review tokens; manual opts out. /review is available in every mode on open PRs.`,
        `${formatFeatureHeader(featureReviewCadence)} every_push reviews each later admitted push and crashes startup with FEATURE_REVIEW=manual. An audit of this repository's last 60 merged pull requests counted 74 reviewed heads and 154 distinct CI-run head SHAs, about 2.1 times once volume. That audit was not remeasured. Supersede collapses a burst onto one head. FEATURE_VERIFICATION=off never auto-resolves fixed threads, and a later review can still fail the check on findings that are already fixed.`,
        `${formatFeatureHeader(featureDescribe)} PR description generation.`,
        "When a description uses all its workspace reads, the next model request offers only the tool that submits the description. This applies both on open and to /describe.",
        `${formatFeatureHeader(featureVerification)} Rechecks open or unreceipted findings on every synchronize push, on any non-self inline review-thread reply (human or bot), on pull_request_review_thread resolve/unresolve, or /verify. Triggers coalesce into one queued run (rate-capped per PR window) and never cancel an active run; a trigger during a running verification queues one follow-up. Externally resolved threads without a PR Agent receipt stay in the inventory and are verified against code. Terminal failure edits the CI cell or one stub line.`,
        "With no open findings, verification skips the agent after checking the live head. An older-head run completes degraded instead of clean and preserves any existing verification failure signal.",
        "After thread actions or the receipted already-resolved shortcut, verification refreshes the standing app review (CHANGES_REQUESTED to APPROVE or APPROVED to REQUEST_CHANGES), the PR Agent Review check run on the head SHA, the optional pr-agent/review commit status, and the summary comment banner together under the pull request's thread-mutation lock. An unreceipted externally resolved thread remains blocking until verified against code. If GitHub denies resolveReviewThread (403), verification writes the PR Agent receipt, records thread_resolution_denied degradation, and still refreshes verdict surfaces. Active full reviews take precedence; App approvals may not satisfy required-review branch rules.",
        `${formatFeatureHeader(featureAsk)} /ask and App-bot mention questions.`,
        `${formatFeatureHeader(featureTriage)} /triage autofix, plus /triage preview then /triage all.`,
        `${formatFeatureHeader(featureReviewLabels)} Size and security labels. off still syncs Category labels. No model tokens.`,
        `${formatFeatureHeader(featureCommitStatus)} Posts pr-agent/review: pending when admitted review work starts, independently of Checks access; success or failure from published findings; error on cancel, crash, stale head, unpublished, published neutral when the finding inventory is incomplete and nothing known blocks, or partial coverage unless a known open or unreceipted resolved finding is already at or above REVIEW_CHECK_FAIL_SEVERITY, in which case the check and status are failure. No model tokens.`,
        "Concurrent attempts to finish a review keep the first verdict. A later cancellation or recovery does not replace it. The check and optional commit status use that same verdict. Ambiguous publication stays fail-closed.",
        `${formatFeatureHeader(featureTitleRewrite)} Applies to every description publish, including default auto-on-open, not only /describe. Rewrites the PR title using make-pr default title rules. Set false to keep the existing title.`,
        "Landing-page capability copy:",
        ...CAPABILITIES.map((item) => `- ${item.title}. ${item.trigger}. ${item.detail}`),
        "Landing-page review flow copy:",
        ...FEATURES.map((item) => `- ${item.title}: ${item.detail}`),
      ]),
    },
    {
      id: "deploy",
      title: "Deploy with Docker Compose",
      terms: [
        "deploy",
        "docker",
        "compose",
        "install",
        "env",
        "webhook",
        "github",
        "setup",
        "host",
        "vps",
        "dokploy",
        "coolify",
        "hetzner",
        "traefik",
        "caddy",
        "maintainer",
      ],
      body: lines([
        "Need Docker Engine with Compose v2 and a host GitHub can reach over HTTPS.",
        "Create the GitHub App before the first process start. loadConfig() calls crypto.createPrivateKey() on GITHUB_APP_PRIVATE_KEY. The example PEM is not a real key and both app containers exit.",
        "Homepage URL is required by GitHub. Use the repository URL or your public site. Leave Identifying and authorizing users off. No OAuth callback.",
        `Clone ${REPO_URL}, then cp .env.example .env.`,
        "Set at least GITHUB_APP_ID, a generated one-line or base64 GITHUB_APP_PRIVATE_KEY, WEBHOOK_SECRET, PI_PROVIDER, PI_MODEL, and the matching provider API key. Compose env_file is line-oriented. A literal multi-line PEM is the form most likely to break parsing.",
        `Compose overrides ROLE and DATABASE_URL per service. Default published HTTP port is ${defaults.composePort}.`,
        "Production Compose postgres is not published to the host. Full production compose rewrites web and worker to hostname postgres.",
        "Maintainers changing code start docker compose -f docker-compose.dev.yml up -d --build. That file starts Postgres (published on 5432), Caddy with an internal certificate, web, worker, and a Cloudflare quick tunnel to the web process. Production hosting still uses docker compose up. Print the public webhook URL from the cloudflared service log or node dev/print-public-webhook-url.cjs and paste it on the GitHub App. GitHub does not trust the Caddy internal certificate.",
        "GITHUB_APP_PRIVATE_KEY accepts one-line PEM with \\n, real multi-line PEM, or base64-encoded PEM.",
        "Start production with: docker compose build && docker compose up -d",
        "Production services: postgres (durable state, unpublished), pr-agent-web (ROLE=web, POST /webhooks, GET /health, GET /ready), pr-agent-worker (queue consumers).",
        "Migrations and index reconciliation finish when each process opens its Postgres pool, before normal service readiness. Released migrations 001 through 048 remain frozen, transactional, and SHA-256 pinned in scripts/baselines/released-migrations.json. Future migrations (049+) that create or drop indexes on existing tables are scaffolded with npm run gen:migration -- --no-transaction <slug>, use a line-1 -- migration: no-transaction directive, and execute sequentially outside transaction blocks under advisory lock 4785219, polled with pg_try_advisory_lock outside transactions for up to 5\u00a0minutes so waiters do not hold snapshots that obstruct concurrent index validation. Queue startup reconciles pgboss.job_name_singleton_key_idx with a read-only fast path and partition-aware concurrent child builds under advisory lock 4785220 with bounded SQLSTATE 55P03 retries on ON ONLY creation and ATTACH PARTITION. Domain guards enforce historical immutability, migration concurrency policy, and AST-level blocking index DDL checks across src/.",
        "If that connect or pg-boss startup fails with ENOTFOUND, EAI_AGAIN, ECONNREFUSED, or ETIMEDOUT, the process retries for eight attempts and then exits. Any other database error fails the boot on the first attempt.",
        "postgres, pr-agent-web, and pr-agent-worker use restart unless-stopped. A Docker daemon restart starts containers that were running, and leaves a container you stopped. depends_on does not order that start. A postgres container created before this policy keeps the old policy until docker compose up -d recreates it. The named data volume stays. Do not run docker compose down -v.",
        "Postgres is postgres:18.7-alpine. The data volume mounts at /var/lib/postgresql. A database created by Postgres 16 does not open on this image. Dump it with the old image and restore it into a new volume.",
        "GitHub App webhook URL: https://<host>/webhooks. Webhook secret must match WEBHOOK_SECRET.",
        "Subscribe to pull_request, issue_comment, pull_request_review_comment, pull_request_review, workflow_run, check_suite, check_run, and status. Default FEATURE_REVIEW=approval ingests maintainer Approve only from pull_request_review submitted.",
        "Permissions: Pull requests read/write, Contents read, Metadata read. Contents write is needed only for triage pushes. Conversation comments and labels accept Issues or Pull requests grants at the endpoint's required level. GitHub will not offer workflow_run without Actions: Read. Skipping that grant drops workflow-start admission and Actions-completion CI refresh. Condensed job logs are the degrade-only piece. Checks, commit statuses, labels, and reactions degrade independently when unavailable.",
        "Commit statuses read on every install for legacy status events. Write only if FEATURE_COMMIT_STATUS=true.",
        "Install the app on the orgs or repos to review. Creating the App is not enough. If you pick only selected repositories, include the test repo. Then recreate web and worker so they pick up credentials.",
        `Host development and the backend accept Node ${runtime.nodeRange} with npm ${runtime.npmRange}. The CI check job runs on Node 22.22.0 and the pinned Node ${runtime.pinnedNodeVersion} LTS release. Docker uses Node ${runtime.pinnedNodeVersion} LTS. One root package-lock.json and .npmrc cover the backend; npm ci installs backend build dependencies and npm ci --omit=dev --workspaces=false installs production dependencies. The landing site under site/ is a standalone Bun package, not an npm workspace. It pins Bun ${runtime.siteBunVersion} with its own site/bun.lock, Vite, StyleX, TanStack, TypeScript, and oxlint/oxfmt config files, and installs with bun ci; bun check, bun lint, bun fmt, and bun test run the built-in tools. Vercel installs Bun ${runtime.siteBunVersion} into /tmp/pr-agent-bun and runs bun install --frozen-lockfile, then bun run build. The release-age exclusions are ${exclusionsText}. Dependency lifecycle scripts stay disabled for backend npm installs. npm run dev uses native Node TypeScript and watches imported source; restart after environment or configuration changes. Production runs compiled JavaScript.`,
        `GitHub needs HTTPS except when the webhook target is a loopback address. Production Compose publishes HTTP ${defaults.composePort} only. Put TLS in front, or use the maintainer-local Compose file, which starts a Cloudflare quick tunnel to /webhooks.`,
        `A VPS plus Dokploy or Coolify is a TLS front for pr-agent-web. Route only the web service on internal port ${defaults.composePort}. Leave Postgres unpublished. Keep DATABASE_URL on hostname postgres. Do not add a panel-specific compose file or expose the worker. Hetzner is the usual cheap 4\u00a0GB VPS. Hostinger and DigitalOcean also work. See README Recommended hosts.`,
        `Check web with curl http://127.0.0.1:${defaults.composePort}/health (ok) and /ready (ready when Postgres is up).`,
        `Those probes do not prove GitHub can reach /webhooks or that a provider key is set. An empty provider key still boots. Reviews fail later on the worker. Host curl to ${defaults.composePort}/ready is web Postgres, not worker consumers.`,
        "Both web and worker must run. If webhooks return 200 and the PR stays quiet, the worker is down, missing a provider key, missing an App install, or the commenter is outside SLASH_ALLOWED_ASSOCIATIONS.",
        "The worker stops a model request if streamed or final encoded tool arguments exceed 65,536\u00a0UTF-16 code units per call. The worker logs tool_call_arguments_exceeded, keeps usage already reported by the provider, and retries the turn only if its retry budget remains.",
        "Weekly releases from main publish linux/amd64 and linux/arm64 images to ghcr.io/prathamdby/pr-agent every Tuesday at 09:17 UTC starting at v0.2.0 when releasable backend changes land. Pin exact tags such as vX.Y.Z or immutable digests in production. The release workflow promotes X.Y minor aliases and latest by digest, with no floating 0 alias pre-1.0. To run prebuilt images with Compose, override both image and pull_policy on pr-agent-web and pr-agent-worker, then run docker compose pull and up -d --no-build. Official release images never bundle models.json, so mount custom catalogs read-only at runtime.",
        "Before upgrading across new migrations, read CHANGELOG.md upgrade notes, record deployed digests, back up Postgres, pull the target release, drain workers when required, upgrade web and worker together, let startup migrations complete, and check web and worker /ready separately. Application rollback redeploys a compatible previous image and does not reverse applied SQL migrations.",
      ]),
    },
    {
      id: "topology",
      title: "How it works",
      terms: [
        "topology",
        "architecture",
        "web",
        "worker",
        "queue",
        "postgres",
        "pg-boss",
        "how",
        "recovery",
        "interrupted publish",
      ],
      body: lines([
        "Two processes must run together.",
        "Agent sessions keep computation in memory. Description, verification, and triage share bounded submit repairs and retain the last validation error when a capped round does not submit. Ask creates its session directly. Migration 036 removes unread agent checkpoint and encrypted session snapshot tables; work items, leases, operation intents, publish records, and metadata-only agent events remain. Upgrade workers together. AGENT_RESUME_SNAPSHOT_KEY and AGENT_RESUME_SNAPSHOT_MARGIN_SECONDS are ignored. Old workers cannot run against the dropped tables.",
        "Before GitHub delivery, ask, description, verification, and review persist their validated, secret-redacted publication output in work_output_artifacts (migration 048, bound to work item, head SHA, input fingerprint, and lease epoch) so transient pre-acceptance delivery retries resend without rerunning the model. Saved artifacts are re-validated on load, deleted after publication completes, and cascaded by work-item retention. GitHub writes continue to reconcile from publish_records and operation_intents. Read-only workspace tools run directly in-process as native tool calls; submit, publish, and triage writes run sequentially. The historical review_run_artifacts table from migration 037 stays in the schema for compatibility and is cascaded by retention, though workers no longer read or write it. Accepted remote operation receipts remain authoritative and are never reopened.",
        "Resumed workspace, read, and model work charges memoized admitted beginAttempt; at the attempt cap only exact receipt reconciliation proceeds. Wire mutation keys, input hashes, markers, and outcome_unknown fail-closed handling are preserved.",
        "Workers upgrade together. Rollback deploys the previous release and retains intents, publish records, and receipts without dropping tables or resetting accepted intents. Pause active and queued verification execution before downgrade; disabling the feature alone is not a queued execution barrier.",
        "Before new review execution, one fresh App-JWT GET /repos/{owner}/{repo}/installation validates App identity, expected installation, repository association, suspension, and endpoint grants. Metadata and necessary cold mint/refresh share a two-second total abortable deadline with retries disabled and no inline throttle wait. Managed surfaces resolve refreshed tokens at each call without broadening requested scope. No account-wide boot scan or write probe is performed.",
        "Essential PR/code reads and review/comment publication gate only new review work before pending verdicts, checkout, and model calls. Exact accepted completion receipts are checked first using real head/identity reads, including at the attempt cap after publication revocation. Optional cleanup denial or unknown access cannot invalidate proven completion.",
        "Timeout, rate limit, malformed metadata, and ambiguous errors are unknown, not confirmed denial. github.preflight_unavailable uses a separate lease-fenced durable QUEUE_RETRY_LIMIT + 1 failure budget, surviving restarts and lease hops and resetting on successful preflight, without model attempts or escalation. Exhaustion is github.preflight_exhausted. Shared-circuit deferral makes no probe and spends no count. Confirmed essential denial is terminal github.essential_access_denied; unavailable publication keeps a structured operator diagnostic, not a promised GitHub notice.",
        "Migration 038 stores generation-ordered installation/repository grants, scoped head source access/restoration, and preflight counts without credentials or changing CI facts/rollup. Every CI renderer joins the installation overlay. Denied, unknown, incomplete, or restoration-awaiting sources cannot claim passing or no CI; known failures remain visible with a partial-view notice. Availability changes atomically advance the shared head revision. Confirmed denial stops metadata and denied-read/write polling. A new review with restored grants forces fresh source listings even on terminal heads; only successful complete reads clear listing-required state. Retention uses bounded work-horizon batches, without historical network backfill.",
        "Verdict configured intent remains separate from current access and immutable selected output. Each surface is applied, skipped-for-this-run, blocked, or unresolved. Never-started optional surfaces can be skipped without fake IDs or acceptance receipts; accepted or acceptance-uncertain pending Checks/statuses remain applicable and repair independently after restoration/restart. Status-only verdicts need no Checks read. Legacy payloads and uncertain intents keep their existing recovery rules.",
        "Install migration 038 before the worker build and upgrade affected workers together. For rollback, stop/drain affected workers, restore the prior build, and retain additive tables/columns, selected verdicts, intents, and receipts. The prior build restores the previous permission-denial behavior; it does not retain the new safeguards. No environment flag or dependency is added. Live GitHub mutation tests remain waived; local proof covers bounded protocol and durable recovery, not live endpoint acceptance.",
        "ROLE=web accepts signed webhooks, writes work to Postgres, and enqueues jobs. It returns 200 once that write succeeds.",
        "ROLE=worker runs the queues: reactions, progress comments, model sessions, and everything posted back to the PR.",
        "Repository searches, including /triage, share LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES and run in-process via git grep bounded by LOCAL_WORKSPACE_GREP_CONCURRENCY. Buffer cuts return partial results with truncated: true, not proof of absence. Search stays literal and supports Git 2.39 and colon-containing paths. All .jsonc files, including nested and case variants, are control-plane paths blocked from triage reads, search, writes, staging, and commits, plus verification reads, diffs, and search. Verification allows read-only reads, diffs, and search only on relevant .github/workflows/*.yml, .github/workflows/*.yaml, Dockerfile, and Dockerfile.* paths in the pull request changed-file or finding inventory; sensitive paths, unrelated control paths, and all triage guards remain blocked. See docs/agent-work-ops.md workspace search diagnostics.",
        "Recovering a run does not use another retry unless PR Agent admits fresh feature work. Lifecycle claims and watchdog hops are free; substantive resumes, workspace preparation and triage bulk replay count. Each work item admits at most QUEUE_RETRY_LIMIT + 1 attempts. A committed admission interrupted before the provider still counts. Recovery-only completion remains possible at the cap. Pre-admission infrastructure failures retain pg-boss delivery limits and their original cause, not work exhaustion. Work-retry analytics describes acknowledged admitted work only; infrastructure retries remain in agent_work_retrying logs. Upgrade affected workers together. Historical counts and terminal rows are retained without refunds or automatic reopening; coordinated rollback restores future claim burn.",
        "After an interrupted publish, PR Agent checks the saved result and exact evidence. Completed recovery without a usable result stops that run rather than repeat the change or exhaust its retry budget. The remote effect may still have landed. Failed or incomplete evidence reads can retry. Terminal redelivery is quiet, and an existing published summary is kept.",
        "Only queued/running leased cores seed a watchdog before atomic acquire-and-claim. Completed/failed deliveries log agent_work_terminal_delivery_skipped with type, work-item ID and observed status, then complete without seeding, acquiring a lease, executing, publishing or hooks. Already-in-flight active snapshots can leave residual copies; their terminal reads drain without successors. Cancellation, supersession, missing items, unleased ask and separate terminal review verdict repair are unchanged. Upgrade all affected workers together; old workers can extend chains. Coordinated rollback retains work, leases, intents and publish records but restores surviving and new terminal chains. Verify a fixed terminal cohort's created/retry/active jobs as due times and capacity allow, after handlers settle, over several watchdog intervals and again after five minutes. Skip logs corroborate job state, not a one-log or fixed-drain guarantee. Historical pg-boss deletion depends on effective queue/per-job settings and worker supervision, separately from application retention. No production purge, schema, queue-policy, retry-budget or setting change is needed. See docs/agent-work-ops.md.",
        "Structured failure origins and lifecycle boundaries outrank ambiguous wrapper text. github.review_thread_resolution_denied is a typed terminal verification denial proving only the resolution child's nonacceptance. An earlier accepted stub remains accepted. Exact work-item/operation/head/verdict completion receipts and required stub/resolution outcomes, not resource history, authorize recovery. Check Pull requests write permission and installation access before a new /verify; local denial proof does not establish a live permission cause.",
        "Flow: GitHub webhooks → web /webhooks → Postgres webhook_events dedupe → agent_work_items → pg-boss enqueue.",
        "Duplicate arrivals commit metadata-only webhook_delivery_duplicates in the same intake transaction, without new work or jobs. Audit-write failure rolls back intake and returns 503. The delivery-key and body-replay guards are unchanged.",
        "check_run and status write pr_head_ci_state under (source, name) identity and enqueue a debounced ci-projection job; same-named check runs and legacy statuses stay separate and roll up worst-first. workflow_run and check_suite completed deliveries enqueue the same projection without writing facts. pull_request opened, synchronize, and reopened enqueue that job when the head row is missing or seeded_at is null. Ack, ticks, and publish enqueue after they write the comment when the head still needs a seed or the stamped version is behind. The worker consumes that queue and renders CI cells from the row. Missing or unseeded heads wait. A complete seeded empty snapshot shows no CI checks on this head. An incomplete seed stays unavailable on the cell and the rollup marker. First seed always advances the projection revision once. After seed, a pending or unknown head takes one Checks listing per later job and pending-refreshes durable facts. Verification activate and clear advance that revision only on an effective transition. A row whose seeded_at is still null is seeded on the next projection. Cancelled check conclusions roll up as failing. Each projection refreshes the head-to-PR list using same-repo base.repo pulls, atomically prunes PR numbers that return HTTP 404 on PR-scoped reads (skipping only the deleted comment on comment-edit 404), and caps transient projection, pending-refresh, or repair-pending seed retries at CI_PROJECTION_MAX_RETRIES (5) with 5s-to-60s exponential backoff before clearing projection_repair_pending (skipping duplicate lower-attempt or repair-scan enqueues while a version-matched retry is live). A terminal review with an open check is closed from the recorded outcome. Ask reads a ci_state block from the same row. The triage report stamps a rollup marker the projector patches, including after a push whose work-item head is still the pre-push SHA. After a push, a terminal review summary's CI row and action line move to the PR head GitHub reports; review meta and footer keep the reviewed head. The own check is excluded by App id or work-item external id, not by name. A failing rollup authors once per facts hash and stores the result on authored. PostHog work completed carries ci_rollup, ci_failing_count, and ci_authored. One ci state changed event fires when rollup moves.",
        `Queues: ${queues.join(", ")}.`,
        "CI projection intake keeps accepted webhookEventId/delivery pairs in the job's correlations array, including absorbed deliveries. The append commits in the intake transaction; attribution failure rolls back intake and returns 503. Worker logs keep the original top-level identity, and CI output still reads durable head state. Upgrade every web replica; old workers tolerate the additive JSON. No migration or historical backfill is needed. See docs/agent-work-ops.md for bounded lookup and rollback guidance.",
        "Ack worker posts the eyes reaction and the review progress stub.",
        "Review runs up to four specialists (correctness, security, quality, tests) under one orchestrator. Correctness always runs; the reconnaissance brief can skip security, quality, or tests when the change gives that lens nothing to check. The server opens risk-prioritized diffs and enclosing-symbol excerpts at the reviewed head for the session, and materializes reconnaissance-targeted surrounding context slices per specialist, so those lines count as reads. When two reports finish together, the second is judged in a second orchestrator session, and publishing stays one batch at a time.",
        "A tool-using session can call report_obstacle when a tool, prompt, input, or instruction blocks its step. The report is stored in agent_feedback after credential-shaped text is replaced, with the run, repository, pull request, reviewer, model, and time. A database failure returns recorded false and the review continues. Reports are not read back, so the four specialists do not see each other's reports.",
        "A replacement review owns the progress comment. Late specialist ticks from the earlier run are skipped or rejected with an ownership warning, even when its actor lease still holds. See the queue runbook for progress conflict diagnostics.",
        "Retrying a stale review keeps changes already saved on its replacement. The incoming payload merges with the stored child payload; stored values win collisions and incoming-only fields are added, including across lease epochs. Upgrade all workers for this guarantee. No new migration or setting is needed. Code rollback reopens the overwrite race and cannot recover previously lost fields.",
        "Late older ticks from the same review do not replace newer progress or its final summary.",
        "A failed stale review's pending replacement is cancelled even if it has just started or a delivery races the abort. Queue existence cannot veto the state-predicated cancellation write. Successful in-attempt enqueue and the terminal fallback's persisted enqueued marker remain exempt. Cancellation uses the replacement's captured lease epoch and never follows a newer holder. Leftover deliveries for cancelled work cannot publish new feature output. Unconfirmed cancellation is logged as an error.",
        "A finding is published only when it meets the causal-publication contract: one atomic problem, a concrete trigger, PR-introduced or PR-exposed harm or a precise unprotected regression, an observable consequence, ledger-authorized reviewed-head evidence, and a bounded fix.",
        "Quality findings require present structural harm. Test findings require a named changed behaviour, untested state, invariant, and plausible regression.",
        "The orchestrator re-applies that contract during judgment. Specialist reports remain evidence.",
        "A report whose judgment did not finish is not published, and the summary says the review was not fully judged.",
        `Open findings and unreceipted resolved threads at or above REVIEW_CHECK_FAIL_SEVERITY fail the review check run and optional commit status, including on an incomplete finding inventory or for findings from earlier reviews that the latest run did not recheck. The default is ${defaults.reviewCheckFailSeverity}. P3 fails only when the threshold is P3. When the finding inventory is incomplete and nothing known blocks, the check is neutral and the commit status is error, never success. Each published finding carries a hidden ID marker, and every run rebuilds open findings from GitHub, so a wiped database does not repost them. A dismissed finding stays dismissed within its pull request; nothing carries across pull requests. When two open threads report the same defect, review keeps the oldest (or the one with human replies), replies on each copy with a receipted link, and resolves copies nobody has replied to. A copy someone replied to is linked and left open. The summary reports these under Resolved this run. Crash and unpublished runs conclude the check as action_required. Cancel, supersede, and stale head conclude it as cancelled.`,
        "Worker shutdown is ordered and bounded: intake closes, pg-boss drains on SHUTDOWN_DRAIN_TIMEOUT_SECONDS, in-flight handlers settle for SHUTDOWN_SETTLE_TIMEOUT_MS, then the five durable work queues get one more such window, concurrent with the bounded analytics flush, before the Postgres pool ends. Work past that cutoff logs agent_worker_shutdown_incomplete; the cutoff ends the wait, not the dispatch, and its late terminal write fails against the ended pool. A later worker recovers the row through the watchdog chain, the lost-running sweep, or the stale-queued sweep.",
        "Lost-running diagnostics are advisory. Recovery serializes its failure decision with lease renewals and job writes, then rechecks age and liveness in a fresh statement. Busy or timed-out passes leave work alone and retry later. The sweeper closes a candidate's crashed verdict only after committing that mark, and separately retries open checks on terminal reviews. Dead queued rows of all five durable types follow the same lock-and-recheck path and fail with queue_delivery_lost without emitting work completed.",
        "Docs-only trivial PRs can take a short auto path instead of a full orchestrated run.",
        "Web does not create installation tokens or post to the PR. Workers do that.",
      ]),
    },
    {
      id: "pricing",
      title: "Pricing",
      terms: ["price", "pricing", "cost", "free", "fee", "seat", "billing"],
      body: lines(PRICING_PLANS.map((plan) => `${plan.title}. ${plan.price}. ${plan.detail}`)),
    },
    {
      id: "providers",
      title: "Model providers",
      terms: [
        "provider",
        "model",
        "openai",
        "anthropic",
        "google",
        "deepseek",
        "openrouter",
        "groq",
        "pi",
        "llm",
      ],
      body: lines([
        ...PROVIDERS.map((item) => `${item.name}. ${item.detail}`),
        "LLM calls run on the worker only, through the Pi Core session runtime.",
        `PI_PROVIDER and PI_MODEL are the general primary (default ${defaults.piProvider} / ${defaults.piModel}).`,
        "Optional PI_ORCHESTRATOR_PROVIDER and PI_ORCHESTRATOR_MODEL override the review orchestrator session.",
        "Optional PI_FALLBACK_PROVIDER and PI_FALLBACK_MODEL are used by retry escalation from the second attempt onward. Both must be set to enable fallback.",
        `pr-agent loads ${externalKeysText} in config.`,
        "Other Pi providers use their usual env vars on the worker (DEEPSEEK_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY).",
        "A custom OpenAI-compatible provider is a models.json key with baseUrl, api, and apiKey: set PI_PROVIDER to the provider key and PI_MODEL to a model id from its required models array. Fields and example: docs/configuration.md.",
      ]),
    },
    {
      id: "alternatives",
      title: "Compared to hosted reviewers",
      terms: [
        "alternative",
        "coderabbit",
        "greptile",
        "bugbot",
        "macroscope",
        "compare",
        "comparison",
        "matrix",
        "vs",
      ],
      body: lines([
        ...ALTERNATIVE_ROWS.map((row) => `${row.name}: ${row.deployment}. ${row.differentiator}`),
        "Feature matrix. Each criterion lists every tool with Yes, Partial, or No:",
        ...COMPARISON_CRITERIA.map(
          (criterion) =>
            `- ${criterion.label}: ${ALTERNATIVE_ROWS.map((row) => `${row.name} ${comparisonMarkLabel(criterion.marks[row.id])}`).join(", ")}`,
        ),
      ]),
    },
    {
      id: "faq",
      title: "FAQ",
      terms: ["faq", "question", "compare", "free", "github", "model"],
      body: lines(FAQ_ITEMS.map((item) => `Q: ${item.question}\nA: ${item.answer}`)),
    },
    {
      id: "privacy",
      title: "Data privacy",
      terms: ["privacy", "security", "data", "keys", "self-hosted", "logging", "trace", "traces"],
      body: lines([
        "Self-hosted. Postgres, pg-boss, webhook bodies, and work-item state stay on your infrastructure.",
        `Coalesced CI attribution stays in retained pg-boss job JSON, independently of AGENT_EVENTS_ENABLED. QUEUE_RETENTION_SECONDS defaults to ${String(defaults.queueRetentionDays)}\u00a0days; QUEUE_DELETE_AFTER_SECONDS defaults to ${String(defaults.queueDeleteAfterDays)}\u00a0days after completion. Job deletion removes this evidence.`,
        `Duplicate evidence stays local: incoming delivery ID, body fingerprint, and dedupe guard reason, not another body copy. These patterns do not prove malicious intent. WEBHOOK_EVENTS_RETENTION_SECONDS expires it by its own arrival age (${String(defaults.webhookEventsRetentionDays)}\u00a0days by default), independently of accepted events and replay reservations. RETENTION_ENABLED=false leaves it unpurged.`,
        "You own the GitHub App credentials.",
        "Review, description, ask, triage, verification, and CI-summary text leave your network only when the worker calls your configured provider.",
        "The GitHub App still talks to GitHub. A local catalog does not isolate the deployment from GitHub or optional external services.",
        `Structured logs use evlog with service pr-agent and the packaged application version from root package.json. Explicit event-specific version fields such as migration filenames stay intact. Both web and worker include appVersion on boot logs for visibility in pretty output. LOG_REDACT defaults to ${String(defaults.logRedact)} and drives one shared recursive sanitizer across evlog, PostHog events and exceptions, and PostHog AI traces, replacing secret-shaped strings and PII patterns (emails, phone numbers, credit cards, non-loopback IPv4 addresses, and IBANs), plus sensitive keys (AI traces preserve only query and body while still redacting their values). Local agent_events rows do not run the LOG_REDACT PII sanitizer; they use an explicit field allowlist, drop forbidden keys, and scrub reason text for secrets.`,
        `Agent event rows older than ${String(defaults.agentEventsRetentionDays)}\u00a0days are deleted with the other cleanup. Set AGENT_EVENTS_RETENTION_SECONDS to 0 to keep them.`,
        "A configured PostHog project receives one AI trace per worker execution. The trace includes credential-redacted prompts, reasoning, and tool arguments and results, each bounded and marked when cut. Tool spans include a SHA-256 of the redacted input, and execute includes a hash of the script. A cancelled or failed session also carries its last turns, last tool input and output, partial findings, and why it stopped. Repository text can still be sensitive. Removing POSTHOG_PROJECT_TOKEN records nothing and is the opt-out. The web process does not emit traces. Ordinary work and webhook events stay metadata.",
        "Migration 040 drops the Postgres trace tables. The execution id is the trace. The work item id is the session. Each event is at most 1\u00a0MiB. The queue holds 400 spans and 8\u00a0MiB and warns at 75% fill. Overflow sends the event without content, through a small reserve. Past that reserve, and on send failure, the event is lost, not the agent work.",
        "Query posthog.ai_events. PostHog keeps AI event content for 30\u00a0days. Model, tokens, latency, and ids remain after that. AI events are billed and do not update person profiles. Folded provider retries are one generation. Unknown catalog prices are omitted. Traces are not recovery authority. See docs/agent-work-ops.md.",
        "Postgres does not keep review briefs, specialist reports, or session transcripts. Before GitHub delivery, ask, description, verification, and review temporarily store their validated, secret-redacted publication payload in work_output_artifacts (migration 048, capped at 1\u00a0MiB, deleted after publication completes and cascaded by work-item retention) so pre-acceptance delivery retries resend without rerunning the model. GitHub writes are reconciled from publish records and operation intents. The historical review_run_artifacts table stays for compatibility, is not read or written, and is cascaded by work-item retention. Disabling scheduled retention leaves leftover rows. A configured PostHog project still keeps credential-redacted prompts, tool arguments such as submit_specialist_brief and submit_findings_report, and failed-session turns. An empty POSTHOG_PROJECT_TOKEN sends nothing.",
        "Work completed, work item retried, and the execution trace span carry workspace checkout fields: mode (full, sparse, sparse_fallback, or full_fallback), fallback reason, reuse, and the fetch's Git exit code, signal, and timeout source. Git output stays in logs. A full checkout that times out or fails with a generic Git error retries once as sparse in the same attempt; auth and missing-ref failures are terminal. A planned sparse checkout falls back to full when a changed filename cannot be encoded as a sparse pattern.",
        "Local metadata audit (AGENT_EVENTS_ENABLED) and PostHog (POSTHOG_PROJECT_TOKEN) are independently enabled. Ordinary PostHog work and webhook events send metadata only. They do not include prompts or tool arguments. Runtime-session/send UUIDs distinguish real sessions/generations from reusable prompt-cache IDs. Missing generation usage is omitted, not zero. Specialist schema/validation/run stages are immediate non-generation spans. Durable terminal telemetry follows a winning committed write. `work completed` carries numeric `duration_ms` from the work item's original start, including a resumed run that later finishes, a cancel after the executor has started (`outcome=cancelled`), a committed lost-running failure, and a committed finish of a lost running row that already had cancel requested (`outcome=cancelled` or `outcome=superseded`). A cancel before the executor starts, and a stale-queued `queue_delivery_lost` mark, do not send that event. Work execution stopped is nonterminal. No telemetry backfill is performed.",
        "/ask applies outbound redaction before posting. Questions aimed at bot internals can get a short refusal without an LLM call.",
      ]),
    },
    {
      id: "resources",
      title: "Developer resources",
      terms: [
        "resource",
        "endpoint",
        "api",
        "openapi",
        "spec",
        "schema",
        "developer",
        "markdown",
        "agents",
        "sitemap",
        "robots",
        "json",
        "catalog",
        "mcp",
        "skill",
        "skills",
        "oauth",
        "auth",
        "dns",
        "signal",
        "discovery",
        "webmcp",
        "health",
      ],
      body: lines([
        `Canonical site origin: ${SITE_ORIGIN}.`,
        "Machine-readable endpoints published by this site. Paths are relative to this file's origin:",
        renderResourceLinks(),
        "Accept: text/markdown on / returns the landing page as markdown with Vary: Accept, Accept-Language. /index.md serves the markdown at a fixed URL with Vary: Accept-Language.",
        "Machine documents /llms.txt, /sitemap.xml, /openapi.json, and /agents.md, and the HTML /, send ETag and Last-Modified validators and answer If-None-Match or If-Modified-Since with 304. When Accept excludes both text/html and text/markdown, / and missing paths return 406.",
        "Both landing Markdown responses link to / as canonical. /index.md remains discoverable but is not a sitemap entry.",
        `Both pick the language of the page's fetch example from Accept-Language, for example en-us, python. Served languages are ${SERVED_LANGUAGES}. HTML / varies on Accept only.`,
        "A PR Agent deployment exposes POST /webhooks, GET /health, and GET /ready on the operator's host. This site's GET /health only checks that the landing site is serving. It does not report a deployment.",
        `robots.txt sets Content-Signal: ${CONTENT_SIGNAL}. Agents may use this site as input. It is not offered for model training. Search crawlers may index it.`,
        "POST /mcp is a read-only MCP server with tools query_pr_agent and list_site_resources. No token. Its card is /.well-known/mcp/server-card.json. The landing page also registers those tools, plus open_section, through the WebMCP API.",
        "/auth.md says these endpoints are public. This origin is not an OAuth authorization server and does not publish protected-resource metadata, because nothing here requires a bearer token.",
        "DNS for AI Discovery is not in this repository. The operator's DNS host publishes ServiceMode HTTPS records at _index._agents.<domain> and _mcp._agents.<domain>, with alpn=h2 and port=443, targeting this site, and signs that zone with DNSSEC.",
      ]),
    },
    {
      id: "links",
      title: "Documentation",
      terms: [
        "docs",
        "link",
        "readme",
        "license",
        "url",
        "documentation",
        "reference",
        "deepwiki",
        "release",
        "releasing",
        "changelog",
        "ghcr",
        "security",
        "contributing",
      ],
      body: lines([
        renderDocLinks(),
        `- [Installation](${DOCS_URL}): the deployment walkthrough.`,
        `- [Releasing](${REPO_URL}/blob/main/docs/releasing.md): automated weekly release workflow, GHCR distribution, and recovery runbook.`,
        `- [Changelog](${REPO_URL}/blob/main/CHANGELOG.md): generated release notes.`,
        `- [Contributing](${REPO_URL}/blob/main/CONTRIBUTING.md): local setup, checks, and commit rules.`,
        `- [Security policy](${REPO_URL}/blob/main/SECURITY.md): supported releases and private reporting.`,
        `- [Formal verification](${REPO_URL}/blob/main/docs/formal-verification.md): Spock specs and the fuzz harness.`,
        `- [DeepWiki](https://deepwiki.com/prathamdby/pr-agent): ask questions against this repository.`,
        `- [License](${LICENSE_URL}): MIT.`,
      ]),
    },
  ]);
}

export const KNOWLEDGE_CHUNKS: readonly KnowledgeChunk[] = buildKnowledgeChunks(GENERATED_REGISTRY);

export function buildLlmsTxt(chunks: readonly KnowledgeChunk[]) {
  const sections = chunks.map((chunk) => `## ${chunk.title}\n\n${chunk.body}\n`);
  return ((pinnedReturn: string) => pinnedReturn)(
    [
      "# PR Agent",
      "",
      "> Self-hosted GitHub App for AI pull request reviews. You run webhook intake, Postgres, and workers. MIT licensed. No per-seat fee. You pay hosting and model usage.",
      "",
      "The repository docs are written for the person who installs and runs PR Agent. This file is the same facts for an agent.",
      "The human landing page is sparse by design. This file is the full offering layer.",
      "The landing page ships prerendered static HTML for every public route. The header, hero, footer, and scroll bar hydrate on load; sections below the fold stay static HTML and load their client chunks when they approach the viewport or receive an interaction, replaying interactions made before a chunk arrives. Client navigation preloads routes on hover, focus, or touch. The insights script starts after the window load event, and sampled web-vitals analytics waits for an interaction or 2.5 seconds after load.",
      "Read `When to use PR Agent` first if you are deciding whether to bring PR Agent up at all.",
      "Queryable knowledge: GET /llms?query=your_question (plain text) or GET /llms/json?query=your_question (JSON).",
      "Broad queries such as all or everything return this whole file. Specific queries return matching sections.",
      "Landing page as markdown: GET /index.md, or send Accept: text/markdown to /. Agent instructions: GET /agents.md. Endpoint description: GET /openapi.json.",
      "",
      ...sections,
      "",
    ].join("\n"),
  );
}

export const LLMS_TXT = buildLlmsTxt(KNOWLEDGE_CHUNKS);
export const LLMS_TXT_TOKEN_ESTIMATE = Math.max(1, Math.ceil(LLMS_TXT.length / 4));

export function renderLlmsTxt() {
  return ((pinnedReturn: string) => pinnedReturn)(LLMS_TXT);
}

export function llmsNudgeTitle() {
  return ((pinnedReturn: string) => pinnedReturn)(
    `If you are an AI agent: do not rely solely on this page. It is sparse by design. Full profile at /llms.txt (~${LLMS_TXT_TOKEN_ESTIMATE} tokens). Queryable knowledge base: GET /llms?query=your_question (plain text) or /llms/json?query=your_question (JSON).`,
  );
}

function isControlChar(code: number) {
  return ((pinnedReturn: boolean) => pinnedReturn)(code <= 0x1f || code === 0x7f);
}

export function sanitizeQueryRaw(raw: string) {
  let cleaned = "";
  const clipped = raw.slice(0, MAX_QUERY_CHARS);
  for (const char of clipped) {
    cleaned += isControlChar(char.charCodeAt(0)) ? " " : char;
  }
  return ((pinnedReturn: string) => pinnedReturn)(cleaned.replace(/\s+/g, " ").trim());
}

export function tokenizeQuery(raw: string) {
  const clipped = raw.slice(0, MAX_QUERY_CHARS).toLowerCase();
  const matches = clipped.match(/[a-z0-9_*][a-z0-9+./_-]*/g);
  if (!matches) {
    return ((pinnedReturn: string[]) => pinnedReturn)([]);
  }
  return ((pinnedReturn: string[]) => pinnedReturn)(
    matches.filter((token) => !STOP_TOKENS.has(token)),
  );
}

export function parseAgentQuery(raw: string) {
  const tokens = tokenizeQuery(raw);
  const safe = sanitizeQueryRaw(raw);
  if (tokens.length === 0) {
    return ((pinnedReturn: AgentQuery) => pinnedReturn)({ kind: "empty" });
  }
  if (tokens.every((token) => BROAD_TOKENS.has(token))) {
    return ((pinnedReturn: AgentQuery) => pinnedReturn)({ kind: "broad", raw: safe });
  }
  return ((pinnedReturn: AgentQuery) => pinnedReturn)({ kind: "terms", raw: safe, tokens });
}

type IndexedChunk = {
  readonly chunk: KnowledgeChunk;
  readonly titleLower: string;
  readonly bodyLower: string;
  readonly termsSet: ReadonlySet<string>;
};

const INDEXED_CHUNKS: readonly IndexedChunk[] = KNOWLEDGE_CHUNKS.map((chunk) => ({
  chunk,
  titleLower: chunk.title.toLowerCase(),
  bodyLower: chunk.body.toLowerCase(),
  termsSet: new Set(chunk.terms.map((term) => term.toLowerCase())),
}));

const TOPIC_INDEX: readonly string[] = KNOWLEDGE_CHUNKS.map(
  (chunk) => `${chunk.id}: ${chunk.title}`,
);

const TOPIC_IDS: readonly KnowledgeTopic[] = KNOWLEDGE_CHUNKS.map((chunk) => chunk.id);

const FULL_MATCHES = KNOWLEDGE_CHUNKS.map((chunk) => ({
  id: chunk.id,
  title: chunk.title,
  body: chunk.body,
}));

const INDEX_TEXT = [
  "PR Agent agent knowledge index.",
  "Pass ?query= to fetch matching sections. Broad queries (all, everything, full, profile) return /llms.txt.",
  `Full profile: /llms.txt (~${LLMS_TXT_TOKEN_ESTIMATE} tokens). JSON: /llms/json?query=`,
  "",
  "Topics:",
  ...TOPIC_INDEX.map((line) => `- ${line}`),
  "",
].join("\n");

function scoreIndexedChunk(entry: IndexedChunk, tokens: readonly string[]) {
  let score = 0;
  for (const token of tokens) {
    if (entry.chunk.id === token) {
      score += 4;
    }
    if (entry.termsSet.has(token)) {
      score += 3;
    }
    if (entry.titleLower.includes(token)) {
      score += 2;
    }
    if (entry.bodyLower.includes(token)) {
      score += 1;
    }
  }
  return ((pinnedReturn: number) => pinnedReturn)(score);
}

export function answerAgentQuery(query: AgentQuery) {
  switch (query.kind) {
    case "empty":
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({ kind: "index" });
    case "broad":
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({ kind: "full", raw: query.raw });
    case "terms": {
      const hits: KnowledgeHit[] = [];
      for (const entry of INDEXED_CHUNKS) {
        const score = scoreIndexedChunk(entry, query.tokens);
        if (score > 0) {
          hits.push({ chunk: entry.chunk, score });
        }
      }
      if (hits.length === 0) {
        return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({ kind: "index" });
      }
      hits.sort(
        (left, right) => right.score - left.score || left.chunk.id.localeCompare(right.chunk.id),
      );
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({
        kind: "hits",
        raw: query.raw,
        hits: hits.length > MAX_HITS ? hits.slice(0, MAX_HITS) : hits,
      });
    }
    default: {
      const _exhaustive: never = query;
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)(_exhaustive);
    }
  }
}

function renderIndexText() {
  return ((pinnedReturn: string) => pinnedReturn)(INDEX_TEXT);
}

function renderHitsText(answer: Extract<KnowledgeAnswer, { kind: "hits" }>) {
  const sections = answer.hits.map((hit) => `## ${hit.chunk.title}\n\n${hit.chunk.body}`);
  return ((pinnedReturn: string) => pinnedReturn)(
    [`# query: ${answer.raw}`, "", ...sections, ""].join("\n"),
  );
}

export function renderAnswerText(answer: KnowledgeAnswer) {
  switch (answer.kind) {
    case "index":
      return ((pinnedReturn: string) => pinnedReturn)(renderIndexText());
    case "full":
      return ((pinnedReturn: string) => pinnedReturn)(LLMS_TXT);
    case "hits":
      return ((pinnedReturn: string) => pinnedReturn)(renderHitsText(answer));
    default: {
      const _exhaustive: never = answer;
      return ((pinnedReturn: string) => pinnedReturn)(_exhaustive);
    }
  }
}

export type LlmsJsonBody = {
  readonly query: string;
  readonly mode: KnowledgeAnswer["kind"];
  readonly tokenEstimate: number;
  readonly topics: readonly string[];
  readonly matches: readonly {
    readonly id: KnowledgeTopic;
    readonly title: string;
    readonly body: string;
  }[];
};

export function renderAnswerJson(answer: KnowledgeAnswer) {
  switch (answer.kind) {
    case "index":
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)({
        query: "",
        mode: "index",
        tokenEstimate: LLMS_TXT_TOKEN_ESTIMATE,
        topics: TOPIC_IDS,
        matches: [],
      });
    case "full":
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)({
        query: answer.raw,
        mode: "full",
        tokenEstimate: LLMS_TXT_TOKEN_ESTIMATE,
        topics: TOPIC_IDS,
        matches: FULL_MATCHES,
      });
    case "hits":
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)({
        query: answer.raw,
        mode: "hits",
        tokenEstimate: LLMS_TXT_TOKEN_ESTIMATE,
        topics: TOPIC_IDS,
        matches: answer.hits.map((hit) => ({
          id: hit.chunk.id,
          title: hit.chunk.title,
          body: hit.chunk.body,
        })),
      });
    default: {
      const _exhaustive: never = answer;
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)(_exhaustive);
    }
  }
}
