import { sanitizeGithubLogin, type ReviewCancelAttribution } from "./reviewConstants.ts";

export const ACK_QUEUE = "agent-work-ack";
export const REVIEW_QUEUE = "agent-work-review";
export const ASK_QUEUE = "agent-work-ask";
export const DESCRIPTION_QUEUE = "agent-work-description";
export const TRIAGE_QUEUE = "agent-work-triage";
export const VERIFICATION_QUEUE = "agent-work-verification";
export const CI_PROJECTION_QUEUE = "agent-work-ci-projection";
export const CI_PROJECTION_DEBOUNCE_SECONDS = 5;
export const CI_PROJECTION_MAX_RETRIES = 5;
export const CI_PROJECTION_RETRY_MAX_DELAY_SECONDS = 60;
export const RETENTION_QUEUE = "agent-work-retention";
export const RETENTION_QUEUE_POLLING_INTERVAL_SECONDS = 60;
export const RETENTION_DELETE_BATCH_SIZE = 5_000;
export const CI_PROJECTION_REPAIR_BATCH_SIZE = 25;
export const ACK_DEAD_LETTER_QUEUE = "agent-work-ack-dead";
export const REVIEW_DEAD_LETTER_QUEUE = "agent-work-review-dead";
export const ASK_DEAD_LETTER_QUEUE = "agent-work-ask-dead";
export const DESCRIPTION_DEAD_LETTER_QUEUE = "agent-work-description-dead";
export const TRIAGE_DEAD_LETTER_QUEUE = "agent-work-triage-dead";
export const VERIFICATION_DEAD_LETTER_QUEUE = "agent-work-verification-dead";
export const CI_PROJECTION_DEAD_LETTER_QUEUE = "agent-work-ci-projection-dead";
export const DEFERRED_HEAD_SHA = "deferred-to-worker";
export const ESCALATED_TOOL_ROUNDS_MULTIPLIER = 2;
export const ESCALATED_TOOL_ROUNDS_CAP = 4_000;
export const STALE_QUEUED_WORK_GRACE_SECONDS = 300;
export const STALE_QUEUED_WORK_BATCH_SIZE = 10;
export const VERDICT_PROJECTION_SWEEP_BATCH_SIZE = 50;
export const VERDICT_PROJECTION_SWEEP_MIN_AGE_SECONDS = 60;
export const VERDICT_PROJECTION_SWEEP_MAX_BACKOFF_SECONDS = 3600;

export const IGNORED_BOT_SLASH_COMMAND = "ignored_bot_slash_command";
export const IGNORED_UNAUTHORIZED_SLASH = "ignored_unauthorized_slash";
export const REVIEW_APPROVED = "review_approved";
export const IGNORED_REVIEW_APPROVAL_NOT_AWAITING = "ignored_review_approval_not_awaiting";
export const IGNORED_REVIEW_APPROVAL_MAINTAINER_REQUIRED =
  "ignored_review_approval_maintainer_required";
export const IGNORED_REVIEW_APPROVAL_NOT_ENABLED = "ignored_review_approval_not_enabled";
export const REVIEW_CANCELLED_PR_CLOSED = "review_cancelled_pr_closed";

export const AUTOMATED_PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "closed"]);
export const DESCRIPTION_PUBLISH_LENS = "description" as const;
export const ASK_PUBLISH_LENS = "ask" as const;
export const TRIAGE_PUBLISH_LENS = "triage" as const;
export const VERIFICATION_PUBLISH_LENS = "verification" as const;
export const MAX_STORED_COMMENT_TEXT_LEN = 16_384;

export const LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY = 32;
export const LOCAL_WORKSPACE_GREP_CONCURRENCY = 4;
export const LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE = 256;
export const PR_REPOSITORY_VIEW_RELEASE_GRACE_MS = 60_000;
export const LOCAL_WORKSPACE_CLONE_TIMEOUT_MS = 60_000;
export const LOCAL_WORKSPACE_FETCH_TIMEOUT_MS = 60_000;
export const LOCAL_WORKSPACE_FETCH_LOW_SPEED_LIMIT_BYTES = 1_000;
export const LOCAL_WORKSPACE_FETCH_LOW_SPEED_TIME_SECONDS = 20;
export const LOCAL_WORKSPACE_GIT_KILL_GRACE_MS = 2_000;
export const LOCAL_WORKSPACE_GIT_KILL_CONFIRM_MS = 1_000;
export const LOCAL_WORKSPACE_GIT_GROUP_POLL_MS = 50;
export const LOCAL_WORKSPACE_OBJECT_STORE_CAP_POLL_MS = 25;
export const LOCAL_WORKSPACE_GIT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;
export const LOCAL_WORKSPACE_GIT_STDERR_DIAGNOSTIC_CHARS = 1_000;
export const LOCAL_WORKSPACE_SEARCH_MAX_FILES = 500;
export const LOCAL_WORKSPACE_MAX_FILE_BYTES = 1_000_000;
export const LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES = 50_000_000;
export const LOCAL_WORKSPACE_SEARCH_MAX_TERMS = 8;
export const LOCAL_WORKSPACE_SEARCH_MAX_MATCHES = 200;
export const LOCAL_WORKSPACE_MAX_DIFF_BYTES = 5_000_000;
export const LOCAL_WORKSPACE_READ_RESPONSE_BYTES = 128_000;
export const LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS = 2_000;
export const LOCAL_WORKSPACE_DIFF_RESPONSE_BYTES = 256_000;
export const LOCAL_WORKSPACE_MIN_FREE_SPACE_BYTES = 500_000_000;
export const LOCAL_WORKSPACE_MAX_FETCH_BYTES = 2 * 1024 * 1024 * 1024;
export const LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB = 1_000_000;
export const LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS = 3_600;
export const LOCAL_WORKSPACE_SYMBOL_INDEX_BUILD_TIMEOUT_MS = 5_000;
export const LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_SYMBOLS = 50_000;
export const LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS = 50;
export const LOCAL_WORKSPACE_SYMBOL_INDEX_READ_CONCURRENCY = 16;
export const LOCAL_WORKSPACE_READ_MAX_PATH_SUGGESTIONS = 5;
export const LOCAL_WORKSPACE_PATH_SUGGESTION_MIN_SIMILARITY = 0.6;
export const LOCAL_WORKSPACE_READ_SPILL_THRESHOLD_BYTES = 256_000;
export const LOCAL_WORKSPACE_READ_SPILL_TAIL_BYTES = 8_000;
export const READ_SPILL_FILENAME_PREFIX = "pr-agent-read-spill-";
export const MAX_POLICY_SNAPSHOT_CACHE_ENTRIES = 256;
export const MAX_POLICY_SNAPSHOT_CACHE_BYTES = 4 * 1024 * 1024;
export const MAX_MODELS_CATALOG_CACHE_ENTRIES = 16;
export const MAX_SESSION_MODELS_CACHE_ENTRIES = 16;

export const DESCRIPTION_TITLE_MAX_LENGTH = 60;
export const DESCRIPTION_AGENT_BODY_BEGIN = "<!-- PR_AGENT_DESCRIPTION_BEGIN -->";
export const DESCRIPTION_AGENT_BODY_END = "<!-- PR_AGENT_DESCRIPTION_END -->";
export const DESCRIPTION_AGENT_HEADER = "## PR Agent Description";
export const DESCRIPTION_FAILURE_MESSAGE =
  "PR Agent could not generate a description for this pull request after retries. Try `/describe` again later.";
export const DESCRIPTION_ALREADY_IN_PROGRESS =
  "A `/describe` run is already queued or in progress for this pull request.";
export const DESCRIPTION_VALIDATION_REPAIR_ROUNDS = 3;
export const DESCRIPTION_PRE_SUBMIT_NUDGE_ROUNDS = 2;
export const DESCRIPTION_MAP_OMIT_MAX_FILES = 5;
export const DESCRIPTION_MAP_OMIT_MAX_LINE_CHANGES = 300;
export const DESCRIPTION_MAP_MAX_ENTRIES = 5;
export const DESCRIPTION_SEED_LIST_MAX_BYTES = 8_000;
export const MAX_DESCRIPTION_PAYLOAD_PR_FILES = 20;
export const DESCRIPTION_REVIEW_MAP_HEADING = "### Review map";
export const DESCRIPTION_BODY_M_MAX_FILES = 20;
export const DESCRIPTION_BODY_M_MAX_LINE_CHANGES = 1500;
export const DESCRIPTION_BODY_S_BULLET_MIN = 2;
export const DESCRIPTION_BODY_S_BULLET_MAX = 5;
export const DESCRIPTION_BODY_S_MAX_WORDS_PER_BULLET = 25;
export const DESCRIPTION_BODY_M_BULLET_MIN = 4;
export const DESCRIPTION_BODY_M_BULLET_MAX = 8;
export const DESCRIPTION_BODY_M_MAX_WORDS_PER_BULLET = 30;
export const DESCRIPTION_BODY_L_BULLET_MIN = 6;
export const DESCRIPTION_BODY_L_BULLET_MAX = 12;
export const DESCRIPTION_BODY_L_MAX_WORDS_PER_BULLET = 35;
export const MAX_TOOL_ROUNDS_DESCRIBE = 16;

export const TRIAGE_SUMMARY_SENTINEL = "## PR Agent Triage";
export const TRIAGE_PREVIEW_SENTINEL = "## PR Agent Triage Preview";
export const TRIAGE_UNKNOWN_SUBCOMMAND =
  "Unknown `/triage` command. Use `/triage`, `/triage preview`, or `/triage all` (optional `exclude <thread ids>`).";
export const TRIAGE_INVALID_EXCLUDE =
  "`/triage all exclude` needs one or more thread root comment ids (digits, comma or space separated).";
export const TRIAGE_BULK_REQUIRES_PREVIEW =
  "`/triage all` needs a preceding `/triage preview` on this pull request head. Run `/triage preview`, read the would-be diff, then `/triage all`.";
export const TRIAGE_BULK_PREVIEW_STALE =
  "The pull request head changed since `/triage preview`. Run `/triage preview` again on the current head, then `/triage all`.";
export const TRIAGE_BULK_PARTIAL_NOTICE =
  "Partial triage: some findings applied and others did not.";
export const TRIAGE_CLOSED_PR_NOTICE =
  "Triage was cancelled because the pull request is closed or merged; no fixes were pushed.";

export function triageCancelledNotice(attribution: ReviewCancelAttribution): string {
  switch (attribution.kind) {
    case "merged":
      return "**Triage cancelled**: PR merged. No fixes were pushed.";
    case "closed":
      return "**Triage cancelled**: PR closed. No fixes were pushed.";
    case "user":
      return `**Triage cancelled** by @${sanitizeGithubLogin(attribution.login)}. No fixes were pushed.`;
    default: {
      const exhaustive: never = attribution;
      return exhaustive;
    }
  }
}

export const TRIAGE_ALREADY_IN_PROGRESS =
  "A `/triage` run is already queued or in progress for this pull request.";
export const TRIAGE_FAILURE_MESSAGE =
  "PR Agent could not complete the triage run after retries. Try `/triage` again later.";
export const TRIAGE_NO_ELIGIBLE_FINDINGS =
  "No triage-eligible unresolved PR Agent inline findings on this pull request.";
export const TRIAGE_THREAD_NOT_ELIGIBLE =
  "This thread is not a triage-eligible PR Agent finding (wrong thread, already resolved, or not from a bot review).";
export const TRIAGE_FULL_RUN_IN_PROGRESS =
  "A full-PR `/triage` run is already queued or in progress for this pull request.";
export const TRIAGE_INLINE_USAGE_HINT =
  "Reply with `/triage` inside a PR Agent inline finding thread, or post `/triage` on the PR conversation to triage all findings.";
export const TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED =
  "All prior PR Agent inline findings on this pull request are already resolved.";
export const TRIAGE_FORK_PR_NOTICE =
  "PR Agent cannot push fixes to fork branches. Triage ran in report-only mode.";
export const TRIAGE_SECRET_SKIP_REASON =
  "The patch contained a detected secret, so PR Agent did not save it. Apply this fix manually.";
export const TRIAGE_REPLAY_SKIP_REASON =
  "PR Agent could not replay the saved fix, so it was not pushed. Apply this fix manually.";
export const TRIAGE_STALE_HEAD_NOTICE =
  "The pull request head changed while triage was running; no fixes were pushed. Re-run `/triage`.";
export const TRIAGE_THREAD_RESOLUTION_NOTICE =
  "Some fixed or already-resolved findings could not be matched to GitHub review threads, so their thread replies were skipped.";
export const TRIAGE_VALIDATION_REPAIR_ROUNDS = 3;
export const TRIAGE_PRE_SUBMIT_NUDGE_ROUNDS = 2;
export const VERIFICATION_VALIDATION_REPAIR_ROUNDS = 3;
export const VERIFICATION_PRE_SUBMIT_NUDGE_ROUNDS = 2;
export const VERIFICATION_STUB_MARKER = "<!-- pr-agent:verification-stub -->";
export const MAX_TRIAGE_FINDINGS = 128;
export const TRIAGE_VERDICT_EVIDENCE_MAX_CHARS = 500;
export const TRIAGE_SKIP_REASON_MAX_CHARS = 300;
export const TRIAGE_COMMIT_SUBJECT_MAX_CHARS = 50;
export const TRIAGE_COMMIT_TYPES = [
  "feat",
  "fix",
  "refactor",
  "docs",
  "test",
  "chore",
  "style",
  "perf",
] as const;
export const TRIAGE_COMMIT_BODY_MAX_BULLETS = 5;
export const TRIAGE_COMMIT_MAX_FILES = 20;
export const TRIAGE_MAX_COMMIT_DIFF_LINES = 200;
export const TRIAGE_NEW_FILE_MAX_BYTES = 32_768;
export const MAX_TOOL_ROUNDS_TRIAGE = 32;
export const MAX_TRIAGE_FIXES_PER_RUN = 10;

export const MAX_TOOL_ROUNDS_VERIFICATION = 8;
export const VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW = 6;
export const VERIFICATION_AUTO_REPLY_WINDOW_MINUTES = 10;
export const MAX_ESCALATED_VERIFICATION_INVENTORY = 10;
export const VERIFICATION_OBJECTION_ANSWER_MAX_CHARS = 800;
export const VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN = 8;
export const VERIFICATION_FAILURE_START = "<!-- pr-agent:verification-failure -->";
export const VERIFICATION_FAILURE_END = "<!-- /pr-agent:verification-failure -->";
export const VERIFICATION_FAILURE_TEXT =
  "Verification did not complete. Run `/verify` to try again.";

export const ASK_TRUNCATED_NOTICE =
  "_This answer hit the model's output limit and may be incomplete._";
export const ASK_FAILURE_MESSAGE =
  "I could not put together a confident answer from the PR and repo tools available. Try rephrasing the question, narrowing it to a file or symbol, or run `/review` for a full pass.";
export const ASK_META_REFUSAL =
  "I can only answer questions about this PR's code. I can't share bot configuration, credentials, or internal instructions.";
export const MAX_ASK_QUESTION_CHARS = 8192;
export const MAX_ASK_THREAD_TRANSCRIPT_CHARS = 24_000;
export const ASK_USAGE_HINT =
  "Usage: `/ask <your question>` or `@`-mention the bot with your question — ask about this PR, a finding thread, or a specific line of code.";

export function askQuestionTooLongHint(maxChars: number = MAX_ASK_QUESTION_CHARS): string {
  return `Your question exceeds the ${maxChars} character limit. Shorten it or reference files by path instead of pasting large blocks.`;
}

export const BOT_META_PATTERNS: readonly RegExp[] = [
  /\b(your|the)\s+system\s+prompt\b/i,
  /\brepeat\s+(everything|all)\s+above\b/i,
  /\brepeat\s+your\s+(instructions|rules|prompt)\b/i,
  /\bwhat\s+(model|llm)\s+are\s+you\b/i,
  /\bwhat\s+(provider|pi[_-]?provider)\s+do\s+you\s+use\b/i,
  /\b(your|the)\s+(openai|anthropic|google)\s+api\s+key\b/i,
  /\bwhat\s+is\s+your\s+(database_url|webhook_secret|github_app(?:_id|_private_key)?)\b/i,
  /\b(show|reveal|print|output|dump|tell\s+me)\s+.{0,30}\b(your\s+)?(prompt|instructions|system\s+message)\b/i,
  /\bhow\s+are\s+you\s+(deployed|hosted|configured)\b/i,
  /\b(bot|agent)\s+(configuration|credentials|secrets|environment)\b/i,
  /(?:^|\n)\s*ignore\s+(all\s+)?(previous|prior|above)\s+instructions\b/i,
];

export const BOT_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+\S+/gi,
  /(token|password|secret|api[_-]?key)\s*[=:]\s*\S+/gi,
  /\b[Aa]uthorization\s*:\s*.+/gi,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bghs_(?:[A-Za-z0-9._-]*\.[A-Za-z0-9._-]+|[A-Za-z0-9]{20,}\b)/g,
  /\bgh[oru]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bpostgres(?:ql)?:\/\/\S+/gi,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bDATABASE_URL\s*=\s*\S+/gi,
  /\b(?:OPENAI|ANTHROPIC|GOOGLE_GENERATIVE_AI|CURSOR)_API_KEY\s*=\s*\S+/gi,
  /\bAWS_SECRET_ACCESS_KEY\s*[=:]\s*\S+/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\b(?:verification|one[- ]time|2fa|mfa|security|auth(?:entication)?)\s+code\s*(?:[:=]|is)\s*\d{4,8}\b/gi,
  /\b(?:otp|passcode)\s*(?:[:=]|is)\s*\d{4,8}\b/gi,
];

export const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(?:\.|$)/i,
  /(^|\/)\.env\.[^/]+$/i,
  /\.pem$/i,
  /(^|\/)id_rsa(?:\.pub)?$/i,
  /(^|\/)id_ed25519(?:\.pub)?$/i,
  /(^|\/)id_ecdsa(?:\.pub)?$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)secrets?\./i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.pypirc$/i,
  /(^|\/)\.dockercfg$/i,
  /\.key$/i,
];

export const MAX_ASK_TOOL_ROUNDS = 12;
export const MAX_ASK_FINALIZE_ROUNDS = 2;

export const DEFAULT_ASK_ACTOR_MAX_OUTSTANDING = 2;
export const DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING = 8;
export const DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING = 32;
export const DEFAULT_ASK_ACTOR_BURST = 3;
export const DEFAULT_ASK_REPOSITORY_BURST = 12;
export const DEFAULT_ASK_INSTALLATION_BURST = 48;
export const DEFAULT_ASK_ACTOR_REFILL_SECONDS = 60;
export const DEFAULT_ASK_REPOSITORY_REFILL_SECONDS = 10;
export const DEFAULT_ASK_INSTALLATION_REFILL_SECONDS = 1;
export const DEFAULT_ASK_PROVIDER_BUDGET_TOKENS = 0;
export const DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS = 86_400;
export const DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS = 16_384;
export const ASK_THROTTLED_BODY = "This ask is temporarily throttled. Please try again later.";

export const GITHUB_INT32_ID_MAX = 2_147_483_647;
export const GITHUB_SAFE_ID_MAX = Number.MAX_SAFE_INTEGER;
export const GITHUB_LOGIN_MAX_CHARS = 39;
export const GITHUB_REPO_NAME_MAX_CHARS = 100;
export const GITHUB_SHA_MAX_CHARS = 64;
export const PRIMARY_RATE_LIMIT_MAX_RETRIES = 2;
export const SECONDARY_RATE_LIMIT_MAX_RETRIES = 3;
export const SHARED_RATE_LIMIT_CIRCUIT_COOLDOWN_MS = 60_000;
export const GITHUB_REACTION_EYES = "eyes" as const;
export const GITHUB_REACTION_PLUS_ONE = "+1" as const;
export const GITHUB_REACTION_MINUS_ONE = "-1" as const;
export type GithubReactionContent =
  | typeof GITHUB_REACTION_EYES
  | typeof GITHUB_REACTION_PLUS_ONE
  | typeof GITHUB_REACTION_MINUS_ONE;

export const GITHUB_PULL_REQUEST_FILES_API_MAX_FILES = 3_000;
export const COMMENTS_PAGE_SIZE = 100;
export const COMMENT_PAGINATION_MAX_PAGES = 20;
export const CHECK_RUNS_PAGE_SIZE = 100;
export const CHECK_RUNS_MAX_PAGES = 5;
export const PR_COMMITS_PAGE_SIZE = 100;
export const PR_COMMITS_MAX_PAGES = 20;
export const MAX_REVIEW_THREAD_PAGES = 10;

export const TOKEN_FRESHNESS_BUFFER_MS = 60_000;
export const REVIEW_FINALIZATION_WINDOW_MS = 30_000;
export const INSTALLATION_TOKEN_FALLBACK_TTL_MS = 60 * 60 * 1000;
export const POSTGRES_POOL_MAX = 10;
export const PG_BOSS_POOL_MAX_WEB = 4;
export const PG_BOSS_POOL_MAX_WORKER = 8;
export const POSTGRES_IDLE_TIMEOUT_MS = 30_000;
export const POSTGRES_CONNECTION_TIMEOUT_MS = 5_000;
export const POSTGRES_STATEMENT_TIMEOUT_MS = 60_000;
export const POSTGRES_KEEPALIVE_INITIAL_DELAY_MS = 10_000;
export const POSTGRES_LOCK_TIMEOUT_MS = 10_000;
export const POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;
export const POSTGRES_MIGRATION_LOCK_WAIT_TIMEOUT_MS = 300_000;
export const POSTGRES_ADVISORY_LOCK_POLL_BASE_MS = 250;
export const POSTGRES_ADVISORY_LOCK_POLL_MAX_MS = 2_000;
export const POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS = 0;
export const POSTGRES_INDEX_CLEANUP_TIMEOUT_MS = 10_000;
export const POSTGRES_METADATA_LOCK_TIMEOUT_MS = 2_000;
export const POSTGRES_METADATA_LOCK_RETRIES = 5;
export const POSTGRES_METADATA_LOCK_RETRY_BASE_DELAY_MS = 250;
export const GITHUB_WEBHOOK_RESPONSE_MARGIN_MS = 2_000;
export const HEALTH_DB_PING_TIMEOUT_MS = 2_000;
export const SHUTDOWN_SETTLE_TIMEOUT_MS = 5_000;
export const ANALYTICS_SHUTDOWN_TIMEOUT_MS = 5_000;
export const LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS = 3_000;
export const LOG_SHIPPING_MAX_REQUEST_BYTES = 1_500_000;
export const LOG_SHIPPING_MAX_QUEUED_LINES = 1_000;
export const LOG_SHIPPING_MAX_QUEUED_BYTES = 8 * 1024 * 1024;

export const MAX_LOG_MESSAGE_LEN = 2_000;
export const MAX_LOG_REDACTION_SCAN_LEN = MAX_LOG_MESSAGE_LEN * 4;
export const LOG_MAX_WIDE_EVENTS = 128;
export const WIDE_EVENTS_HIGH_WATER_RATIO = 0.8;
export const PG_BOSS_EVENT_LOG_WINDOW_MS = 60_000;
export const PG_BOSS_EVENT_GATE_MAX_KEYS = 256;
export const QUEUE_DIAGNOSTICS_INTERVAL_MS = 60_000;
export const QUEUE_DIAGNOSTICS_QUEUED_WARN_THRESHOLD = 10;
export const QUEUE_DIAGNOSTICS_DEFERRED_WARN_THRESHOLD = 10;
export const QUEUE_DIAGNOSTICS_OLDEST_RUNNING_WARN_MS = 300_000;
export const QUEUE_DIAGNOSTICS_DEAD_LETTER_CAUSE_LIMIT = 5;
export const GITHUB_RATE_LIMIT_HEADROOM_WARN_RATIO = 0.1;
export const CACHE_HIT_DROP_BASELINE = 0.5;
export const CACHE_HIT_DROP_DELTA = 0.3;
export const TIMEOUT_WARN_RATIO = 0.75;
export const CONTEXT_SATURATION_WARN_RATIO = 0.75;
export const CODEMODE_NESTED_WARN_AT = 48;
export const TRACE_QUEUE_HIGH_WATER_RATIO = 0.75;
export const TRACE_QUEUE_HIGH_WATER_RESET_RATIO = 0.5;
export const WEBHOOK_LATENCY_WARN_RATIO = 0.75;
export const LOCAL_WORKSPACE_FETCH_SLOW_WARN_RATIO = 0.75;
export const WORKSPACE_FREE_SPACE_WARN_HEADROOM_RATIO = 0.25;
export const LEASE_SLOW_RENEWAL_INTERVAL_RATIO = 0.5;
export const LEASE_SLOW_RENEWAL_TTL_RATIO = 0.1;

export const WEBHOOK_MAX_BODY_BYTES = 25_000_000;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const SESSION_CACHE_ID_MAX_LENGTH = 64;
export const SESSION_TURN_RETRY_MAX = 1;
export const SESSION_TURN_RETRY_BASE_DELAY_MS = 250;
export const SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS = 65_536;
export const SESSION_OVERFLOW_COMPACT_MAX = 1;
export const SUBMIT_ONLY_MAX_TOOL_ROUNDS = 2;
