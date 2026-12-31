import { createHash } from "node:crypto";
import * as v from "valibot";
import { AppError } from "../errors/appError.ts";
import {
  escapeTableHtml,
  escapeTablePlainCell,
  renderTableEm,
  renderTableLink,
} from "../github/markdownFormat.ts";
import type { PrSurface } from "../github/prSurface.ts";
import {
  OWN_COMMIT_STATUS_CONTEXT,
  REVIEW_CI_SUMMARY_FIX_HINT_MAX_CHARS,
  REVIEW_CI_SUMMARY_GRANT_ACTIONS,
  REVIEW_CI_SUMMARY_GRANT_CHECKS,
  REVIEW_CI_SUMMARY_HEADLINE_MAX_CHARS,
  REVIEW_CI_SUMMARY_INCOMPLETE,
  REVIEW_CI_SUMMARY_LOG_MAX_BYTES,
  REVIEW_CI_SUMMARY_LOG_MAX_JOBS,
  REVIEW_CI_SUMMARY_LOG_PER_JOB_MAX_CHARS,
  REVIEW_CI_SUMMARY_LOG_RAW_TAIL_MULTIPLE,
  REVIEW_CI_SUMMARY_MAX_FAILURES,
  REVIEW_CI_SUMMARY_REASON_MAX_CHARS,
  REVIEW_CI_SUMMARY_UNAVAILABLE,
  VERIFICATION_AUTH_FAILURE_TEXT,
  VERIFICATION_BILLING_FAILURE_TEXT,
  VERIFICATION_FAILURE_END,
  VERIFICATION_FAILURE_START,
  VERIFICATION_FAILURE_TEXT,
} from "../settings/index.ts";
import { egressGateway, sanitizeCiSummaryUrl } from "../security/egressGateway.ts";
import { isRecord } from "../util/typeGuards.ts";
import { redactReviewText } from "./findingPipeline.ts";
import { parseEmbeddedJsonObject } from "./repoPolicy.ts";

export type CiSummaryStatus = "passing" | "failing" | "pending" | "none" | "unavailable";

export type CiSourceAccess = "available" | "denied" | "unknown";
export type CiSourceAvailabilityState = {
  readonly access: CiSourceAccess;
  readonly listingRequired: boolean;
  readonly unknownReadCount?: number;
};
export type CiSourceAvailability = {
  readonly checks: CiSourceAvailabilityState;
  readonly statuses: CiSourceAvailabilityState;
};

export function ciSourcesComplete(availability: CiSourceAvailability): boolean {
  return [availability.checks, availability.statuses].every(
    (source) => source.access === "available" && !source.listingRequired,
  );
}

export type CiFailureDetail = {
  readonly name: string;
  readonly reason: string;
  readonly fixHint: string;
  readonly url?: string;
};

export type CiSummary = {
  readonly status: CiSummaryStatus;
  readonly headline: string;
  readonly failures: readonly CiFailureDetail[];
  readonly permissionNote?: string;
};

export type CiCheckRunSnapshot = {
  readonly id: number;
  readonly name: string;
  readonly externalId?: string | null;
  readonly appId?: number | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly htmlUrl: string | null;
  readonly outputTitle: string | null;
  readonly outputSummary: string | null;
  readonly outputText: string | null;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
};

export type CiLegacyStatus = {
  readonly context: string;
  readonly state: string;
  readonly description: string | null;
  readonly targetUrl: string | null;
  readonly updatedAt?: string | null;
  readonly createdAt?: string | null;
};

export type CiRollup = "pending" | "passing" | "failing" | "none" | "unknown";

export const ciCheckFactSchema = v.object({
  name: v.string(),
  source: v.picklist(["check_run", "status"]),
  status: v.string(),
  conclusion: v.nullable(v.string()),
  url: v.nullable(v.string()),
  external_id: v.nullable(v.string()),
  app_id: v.nullable(v.number()),
  check_run_id: v.nullable(v.number()),
  observed_at: v.string(),
});

export type CiCheckFact = Readonly<v.InferOutput<typeof ciCheckFactSchema>>;

export function ciCheckFactStorageKey(fact: Pick<CiCheckFact, "name" | "source">): string {
  return `${fact.source}\n${fact.name}`;
}

export function canonicalizeCiCheckFacts(
  current: Readonly<Record<string, CiCheckFact>>,
): Record<string, CiCheckFact> {
  const checks: Record<string, CiCheckFact> = {};
  for (const fact of Object.values(current)) {
    const key = ciCheckFactStorageKey(fact);
    const existing = checks[key];
    if (existing == null || fact.observed_at > existing.observed_at) checks[key] = fact;
  }
  return checks;
}

function ciCheckFactDisplayName(fact: CiCheckFact, facts: readonly CiCheckFact[]): string {
  const collides = facts.some(
    (other) => other !== fact && other.name === fact.name && other.source !== fact.source,
  );
  if (!collides) return fact.name;
  return `${fact.name} (${fact.source === "check_run" ? "check run" : "commit status"})`;
}

export function ciCheckFactDisplayNames(
  facts: readonly CiCheckFact[],
): ReadonlyMap<CiCheckFact, string> {
  const ordered = [...facts].toSorted((left, right) => {
    const leftKey = ciCheckFactStorageKey(left);
    const rightKey = ciCheckFactStorageKey(right);
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  const used = new Set<string>();
  const names = new Map<CiCheckFact, string>();
  for (const fact of ordered) {
    const base = ciCheckFactDisplayName(fact, facts);
    let name = base;
    let suffix = 2;
    while (used.has(name)) {
      name = `${base} (${suffix})`;
      suffix += 1;
    }
    used.add(name);
    names.set(fact, name);
  }
  return names;
}

export type OwnCheckIdentity = {
  readonly githubAppId: string;
  readonly workItemId?: string;
};

export function isOwnCiCheck(
  identity: OwnCheckIdentity,
  fact: Pick<CiCheckFact, "app_id" | "external_id">,
): boolean {
  if (fact.app_id != null && String(fact.app_id) === identity.githubAppId) return true;
  return identity.workItemId != null && fact.external_id === identity.workItemId;
}

export const FAILING_CHECK_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
  "cancelled",
]);

export const PENDING_CHECK_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "pending",
  "requested",
]);

export const FAILING_LEGACY_STATES = new Set(["failure", "error"]);
export const PENDING_LEGACY_STATES = new Set(["pending"]);

const SNAPSHOT_OBSERVED_AT = "1970-01-01T00:00:00.000Z";

export function isCheckFactFailing(fact: CiCheckFact): boolean {
  if (fact.source === "status") return FAILING_LEGACY_STATES.has(fact.status);
  return (
    fact.status === "completed" &&
    fact.conclusion != null &&
    FAILING_CHECK_CONCLUSIONS.has(fact.conclusion)
  );
}

export function isCheckFactPending(fact: CiCheckFact): boolean {
  if (fact.source === "status") return PENDING_LEGACY_STATES.has(fact.status);
  return (
    fact.status !== "completed" &&
    (PENDING_CHECK_STATUSES.has(fact.status) || fact.conclusion == null)
  );
}

export function classifySnapshot(facts: readonly CiCheckFact[]): CiRollup {
  if (facts.length === 0) return "none";
  if (facts.some(isCheckFactFailing)) return "failing";
  if (facts.some(isCheckFactPending)) return "pending";
  return "passing";
}

export function checkRunSnapshotToFact(
  run: CiCheckRunSnapshot,
  observedAt: string = SNAPSHOT_OBSERVED_AT,
): CiCheckFact {
  return {
    name: run.name,
    source: "check_run",
    status: run.status,
    conclusion: run.conclusion,
    url: run.htmlUrl,
    external_id: run.externalId ?? null,
    app_id: run.appId ?? null,
    check_run_id: run.id,
    observed_at: observedAt,
  };
}

export function legacyStatusToFact(
  status: CiLegacyStatus,
  observedAt: string = SNAPSHOT_OBSERVED_AT,
): CiCheckFact {
  return {
    name: status.context,
    source: "status",
    status: status.state,
    conclusion: null,
    url: status.targetUrl,
    external_id: null,
    app_id: null,
    check_run_id: null,
    observed_at: observedAt,
  };
}

export function observedAtFromGithub(...candidates: Array<string | null | undefined>): string {
  for (const value of candidates) {
    if (value != null && value.length > 0 && !Number.isNaN(Date.parse(value))) {
      return new Date(value).toISOString();
    }
  }
  return new Date().toISOString();
}

export function applyCiCheckFact(
  current: Readonly<Record<string, CiCheckFact>>,
  incoming: CiCheckFact,
  maxChecks: number,
): {
  readonly checks: Record<string, CiCheckFact>;
  readonly accepted: boolean;
  readonly truncated: boolean;
} {
  const canonical = canonicalizeCiCheckFacts(current);
  const incomingKey = ciCheckFactStorageKey(incoming);
  const existing = canonical[incomingKey];
  if (existing != null && existing.observed_at >= incoming.observed_at) {
    return { checks: canonical, accepted: false, truncated: false };
  }
  const next: Record<string, CiCheckFact> = { ...canonical, [incomingKey]: incoming };
  let truncated = false;
  while (Object.keys(next).length > maxChecks) {
    truncated = true;
    let evict: string | undefined;
    let oldest = "";
    for (const [key, fact] of Object.entries(next)) {
      if (key === incomingKey) continue;
      if (evict == null || fact.observed_at < oldest) {
        evict = key;
        oldest = fact.observed_at;
      }
    }
    if (evict == null) break;
    delete next[evict];
  }
  return { checks: next, accepted: true, truncated };
}

export function coerceRollupForIncompleteListing(
  rollup: CiRollup,
  checkRunsComplete: boolean | undefined,
): CiRollup {
  if (checkRunsComplete === false && (rollup === "none" || rollup === "passing")) {
    return "unknown";
  }
  return rollup;
}

export function deriveRollupAfterFactWrite(
  facts: readonly CiCheckFact[],
  previousRollup: CiRollup,
): CiRollup {
  return coerceRollupForIncompleteListing(classifySnapshot(facts), previousRollup !== "unknown");
}

export function isMaterialCiFactChange(
  previous: CiCheckFact | undefined,
  next: CiCheckFact,
): boolean {
  if (previous == null) return true;
  return (
    previous.status !== next.status ||
    previous.conclusion !== next.conclusion ||
    previous.check_run_id !== next.check_run_id
  );
}

export function pickSnapshotFactForIdentity(
  facts: readonly CiCheckFact[],
  stored: CiCheckFact | undefined,
): CiCheckFact | undefined {
  if (facts.length === 0) return undefined;
  if (stored?.check_run_id != null && isCheckFactPending(stored)) {
    const match = facts.find((fact) => fact.check_run_id === stored.check_run_id);
    if (match != null) return match;
  }
  return facts[facts.length - 1];
}

export type GithubSnapshotObservation = "epoch" | "github";

export function buildCiFactsFromGithubSnapshot(
  checkRuns: readonly CiCheckRunSnapshot[],
  legacyStatuses: readonly CiLegacyStatus[],
  identity: OwnCheckIdentity,
  observation: GithubSnapshotObservation,
): CiCheckFact[] {
  const facts: CiCheckFact[] = [];
  for (const run of checkRuns) {
    const observedAt =
      observation === "github"
        ? observedAtFromGithub(run.completedAt, run.startedAt)
        : SNAPSHOT_OBSERVED_AT;
    const fact = checkRunSnapshotToFact(run, observedAt);
    if (isOwnCiCheck(identity, fact)) continue;
    facts.push(fact);
  }
  for (const status of legacyStatuses) {
    if (status.context === OWN_COMMIT_STATUS_CONTEXT) continue;
    const observedAt =
      observation === "github"
        ? observedAtFromGithub(status.updatedAt, status.createdAt)
        : SNAPSHOT_OBSERVED_AT;
    facts.push(legacyStatusToFact(status, observedAt));
  }
  return facts;
}

export type GithubSnapshotMergeMode = "initial-seed" | "pending-refresh";

export function mergeGithubSnapshotIntoChecks(input: {
  readonly stored: Readonly<Record<string, CiCheckFact>>;
  readonly storedTruncated: boolean;
  readonly checkRuns: readonly CiCheckRunSnapshot[];
  readonly legacyStatuses: readonly CiLegacyStatus[];
  readonly identity: OwnCheckIdentity;
  readonly checkRunsComplete?: boolean;
  readonly maxChecks: number;
  readonly mode: GithubSnapshotMergeMode;
}): {
  readonly checks: Record<string, CiCheckFact>;
  readonly truncated: boolean;
  readonly rollup: CiRollup;
  readonly materialChange: boolean;
} {
  const facts = buildCiFactsFromGithubSnapshot(
    input.checkRuns,
    input.legacyStatuses,
    input.identity,
    input.mode === "pending-refresh" ? "github" : "epoch",
  );
  let checks = canonicalizeCiCheckFacts(input.stored);
  let truncated = input.storedTruncated;
  let materialChange = false;

  if (input.mode === "initial-seed") {
    for (const fact of facts) {
      const merged = applyCiCheckFact(checks, fact, input.maxChecks);
      if (!merged.accepted) continue;
      checks = merged.checks;
      truncated = truncated || merged.truncated;
    }
  } else {
    const factsByIdentity = new Map<string, CiCheckFact[]>();
    for (const fact of facts) {
      const key = ciCheckFactStorageKey(fact);
      const list = factsByIdentity.get(key) ?? [];
      list.push(fact);
      factsByIdentity.set(key, list);
    }
    for (const [key, identityFacts] of factsByIdentity) {
      const incoming = pickSnapshotFactForIdentity(identityFacts, checks[key]);
      if (incoming == null) continue;
      const existing = checks[key];
      const merged = applyCiCheckFact(checks, incoming, input.maxChecks);
      if (!merged.accepted) continue;
      if (isMaterialCiFactChange(existing, incoming)) materialChange = true;
      checks = merged.checks;
      truncated = truncated || merged.truncated;
    }
  }

  return {
    checks,
    truncated,
    rollup: coerceRollupForIncompleteListing(
      classifySnapshot(Object.values(checks)),
      input.checkRunsComplete,
    ),
    materialChange,
  };
}

function unavailableSummary(headline: string): CiSummary {
  return { status: "unavailable", headline, failures: [] };
}

function withPartialCiView(headline: string): string {
  return headline.includes("(partial CI view)") ? headline : `${headline} (partial CI view)`;
}

function summarizeCiFactList(
  facts: readonly CiCheckFact[],
  params: {
    readonly failures?: CiSummary["failures"];
    readonly checkRunsComplete?: boolean;
    readonly legacyStatusesComplete?: boolean;
    readonly sourceAvailability?: CiSourceAvailability;
  },
): CiSummary {
  const state = classifySnapshot(facts);
  const availability = params.sourceAvailability;
  const unavailableSources =
    availability == null
      ? []
      : (["checks", "statuses"] as const).filter(
          (source) =>
            availability[source].access !== "available" || availability[source].listingRequired,
        );
  const permissionNote =
    unavailableSources.length > 0
      ? [
          `Partial CI view: ${unavailableSources.join(" and ")} unavailable.`,
          ...(params.sourceAvailability?.checks.access === "denied"
            ? [REVIEW_CI_SUMMARY_GRANT_CHECKS]
            : []),
        ].join(" ")
      : undefined;
  const incomplete =
    params.checkRunsComplete === false ||
    params.legacyStatusesComplete === false ||
    unavailableSources.length > 0;
  if (incomplete && (state === "none" || state === "passing")) {
    return {
      ...unavailableSummary(REVIEW_CI_SUMMARY_INCOMPLETE),
      ...(permissionNote != null ? { permissionNote } : {}),
    };
  }
  switch (state) {
    case "none":
      return {
        status: "none",
        headline: "No CI checks on this head",
        failures: [],
        ...(permissionNote != null ? { permissionNote } : {}),
      };
    case "pending":
      return {
        status: "pending",
        headline: incomplete ? withPartialCiView("⏳ CI still running") : "⏳ CI still running",
        failures: [],
        ...(permissionNote != null ? { permissionNote } : {}),
      };
    case "passing":
      return {
        status: "passing",
        headline: "✅ All CI is passing",
        failures: [],
        ...(permissionNote != null ? { permissionNote } : {}),
      };
    case "failing": {
      const failures = (params.failures ?? []).slice(0, REVIEW_CI_SUMMARY_MAX_FAILURES);
      const displayNames = ciCheckFactDisplayNames(facts);
      const failingNames = facts
        .filter(isCheckFactFailing)
        .map((fact) =>
          egressGateway.sanitizeText("ci_summary", displayNames.get(fact) ?? fact.name),
        );
      const uniqueNames = [...new Set(failingNames)];
      const nameList = uniqueNames.slice(0, 3).join(", ");
      const more = uniqueNames.length > 3 ? ` (+${uniqueNames.length - 3} more)` : "";
      const headline = `❌ CI failing — ${nameList}${more}`;
      return {
        status: "failing",
        headline: incomplete ? withPartialCiView(headline) : headline,
        failures,
        ...(permissionNote != null ? { permissionNote } : {}),
      };
    }
    case "unknown":
      return {
        status: "unavailable",
        headline: REVIEW_CI_SUMMARY_UNAVAILABLE,
        failures: [],
        ...(permissionNote != null ? { permissionNote } : {}),
      };
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export function summarizeCiSnapshot(params: {
  readonly checks: readonly CiCheckRunSnapshot[];
  readonly statuses: readonly CiLegacyStatus[];
  readonly failures?: CiSummary["failures"];
  readonly checkRunsComplete?: boolean;
  readonly legacyStatusesComplete?: boolean;
  readonly sourceAvailability?: CiSourceAvailability;
}): CiSummary {
  const facts = [
    ...params.checks.map((run) => checkRunSnapshotToFact(run)),
    ...params.statuses.map((status) => legacyStatusToFact(status)),
  ];
  return summarizeCiFactList(facts, params);
}

export function summarizeCiFacts(
  checks: Readonly<Record<string, CiCheckFact>>,
  options?: {
    readonly checkRunsComplete?: boolean;
    readonly sourceAvailability?: CiSourceAvailability;
  },
): CiSummary {
  return summarizeCiFactList(Object.values(checks), {
    checkRunsComplete: options?.checkRunsComplete,
    sourceAvailability: options?.sourceAvailability,
  });
}

export type CiAuthoredCache = {
  readonly factsHash: string;
  readonly headline: string;
  readonly failures: readonly CiFailureDetail[];
  readonly permissionNote?: string;
  readonly authoredAt: string;
};

const failureSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1)),
  reason: v.string(),
  fixHint: v.string(),
  url: v.optional(v.string()),
});

const authoredSchema = v.object({
  factsHash: v.pipe(v.string(), v.minLength(1)),
  headline: v.pipe(v.string(), v.minLength(1)),
  failures: v.array(failureSchema),
  permissionNote: v.optional(v.string()),
  authoredAt: v.pipe(v.string(), v.minLength(1)),
});

export function hashCiFacts(checks: Readonly<Record<string, CiCheckFact>>): string {
  const lines = Object.values(checks)
    .map((fact) => [fact.name, fact.source, fact.status, fact.conclusion ?? ""].join("\0"))
    .toSorted();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function parseCiAuthoredCache(value: unknown): CiAuthoredCache | null {
  const parsed = v.safeParse(authoredSchema, value);
  return parsed.success ? parsed.output : null;
}

export const WAITING_FOR_CI_SUMMARY: CiSummary = {
  status: "pending",
  headline: "⏳ Waiting for CI",
  failures: [],
};

export type RenderableHeadCi = {
  readonly summary: CiSummary;
  readonly version: number;
};

export function headCiFactsAreComplete(rollup: CiRollup): boolean {
  return rollup !== "unknown";
}

export function ciSummaryFromFacts(
  checks: Readonly<Record<string, CiCheckFact>>,
  version: number,
  authored?: unknown,
  options?: {
    readonly checkRunsComplete?: boolean;
    readonly sourceAvailability?: CiSourceAvailability;
  },
): RenderableHeadCi {
  const facts = summarizeCiFacts(checks, options);
  const cache = parseCiAuthoredCache(authored);
  if (facts.status === "failing" && cache != null && cache.factsHash === hashCiFacts(checks)) {
    return {
      summary: {
        status: "failing",
        headline: facts.headline.includes("(partial CI view)")
          ? withPartialCiView(cache.headline)
          : cache.headline,
        failures: cache.failures,
        ...(facts.permissionNote != null
          ? { permissionNote: facts.permissionNote }
          : cache.permissionNote != null
            ? { permissionNote: cache.permissionNote }
            : {}),
      },
      version,
    };
  }
  return { summary: facts, version };
}

export function waitingCiSummary(version = 0): RenderableHeadCi {
  return { summary: WAITING_FOR_CI_SUMMARY, version };
}

export const CI_PROJECTION_FORMAT = 1;

const CI_SUMMARY_CELL_RE =
  /<!--\s*pr-agent:ci-summary((?:\s+\w+=[^\s]+)*)\s*-->[\s\S]*?<!--\s*\/pr-agent:ci-summary\s*-->/;

const CI_ACTION_MARKER_RE =
  /<!--\s*pr-agent:ci-action((?:\s+\w+=[^\s]+)*)\s*-->[\s\S]*?<!--\s*\/pr-agent:ci-action\s*-->/;

export const KNOWN_REVIEW_ACTION_CI_PHRASES = [
  "No CI checks ran on this head",
  "CI has not started",
  "CI is unavailable",
  "CI is pending",
  "CI is passing",
  "CI is failing",
] as const;

export type CiSummaryMarker = {
  readonly head: string | null;
  readonly version: number;
  readonly format: number;
};

export type CiProjectionBodyOptions = {
  readonly supersededHead?: boolean;
};

export type CiProjectionBodyDecision =
  | { readonly kind: "reject" }
  | { readonly kind: "current" }
  | { readonly kind: "update" };

function attrsFromMatch(raw: string | undefined): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (raw == null || raw.length === 0) return attrs;
  for (const part of raw.trim().split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    attrs[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return attrs;
}

function markerHeadVersion(attrs: Record<string, string>): {
  readonly head: string | null;
  readonly version: number;
} {
  const versionRaw = attrs.v;
  const parsed = versionRaw != null ? Number(versionRaw) : 0;
  return {
    head: attrs.head ?? null,
    version: Number.isSafeInteger(parsed) ? parsed : 0,
  };
}

function parseFormatAttr(attrs: Record<string, string>): number {
  const raw = attrs.fmt;
  if (raw == null) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function parseCiSummaryMarker(body: string): CiSummaryMarker | null {
  const match = CI_SUMMARY_CELL_RE.exec(body);
  if (match == null) return null;
  const attrs = attrsFromMatch(match[1]);
  return { ...markerHeadVersion(attrs), format: parseFormatAttr(attrs) };
}

export function parseCiSummaryMarkerVersion(body: string): number | null {
  const marker = parseCiSummaryMarker(body);
  return marker == null ? null : marker.version;
}

export function renderCiActionPhrase(phrase: string, format = CI_PROJECTION_FORMAT): string {
  return `<!-- pr-agent:ci-action fmt=${format} -->${phrase}<!-- /pr-agent:ci-action -->`;
}

export function decideCiProjectionBodyUpdate(
  body: string,
  headSha: string,
  version: number,
  options?: CiProjectionBodyOptions,
): CiProjectionBodyDecision {
  const marker = parseCiSummaryMarker(body);
  if (marker == null) return { kind: "reject" };
  if (marker.head != null && marker.head !== headSha) {
    return options?.supersededHead === true ? { kind: "update" } : { kind: "reject" };
  }
  if (marker.version > version) return { kind: "reject" };
  if (marker.version < version) return { kind: "update" };
  if (marker.format < CI_PROJECTION_FORMAT) return { kind: "update" };
  const actionMatch = CI_ACTION_MARKER_RE.exec(body);
  if (actionMatch != null) {
    const actionFormat = parseFormatAttr(attrsFromMatch(actionMatch[1]));
    if (actionFormat < CI_PROJECTION_FORMAT) return { kind: "update" };
  } else if (legacyActionCiPhraseSpan(body) != null) {
    return { kind: "update" };
  }
  return { kind: "current" };
}

function firstNoteAlertBody(body: string): { readonly start: number; readonly end: number } | null {
  const startMatch = /^>\s*\[!NOTE\]\s*$/m.exec(body);
  if (startMatch == null) return null;
  const contentStart = startMatch.index + startMatch[0].length;
  const rest = body.slice(contentStart);
  const lineMatches = [...rest.matchAll(/^>.*$/gm)];
  if (lineMatches.length === 0) return null;
  let end = contentStart;
  for (const line of lineMatches) {
    const absolute = contentStart + line.index;
    if (absolute > end + 1 && !body.slice(end, absolute).includes(">")) break;
    end = absolute + line[0].length;
  }
  return { start: startMatch.index, end };
}

function legacyActionCiPhraseSpan(
  body: string,
): { readonly start: number; readonly end: number; readonly phrase: string } | null {
  const note = firstNoteAlertBody(body);
  if (note == null) return null;
  const segment = body.slice(note.start, note.end);
  for (const phrase of KNOWN_REVIEW_ACTION_CI_PHRASES) {
    const idx = segment.indexOf(phrase);
    if (idx < 0) continue;
    return { start: note.start + idx, end: note.start + idx + phrase.length, phrase };
  }
  return null;
}

function replaceActionPhrase(body: string, phrase: string): string {
  const marked = renderCiActionPhrase(phrase);
  if (CI_ACTION_MARKER_RE.test(body)) return body.replace(CI_ACTION_MARKER_RE, () => marked);
  const legacy = legacyActionCiPhraseSpan(body);
  if (legacy == null) return body;
  return `${body.slice(0, legacy.start)}${marked}${body.slice(legacy.end)}`;
}

export type ApplyCiProjectionBodyResult = {
  readonly body: string;
  readonly kind: "updated" | "current";
};

function stripCiSummaryVersion(body: string): string {
  return body.replace(CI_SUMMARY_CELL_RE, (cell) =>
    cell.replace(/^(<!--\s*pr-agent:ci-summary(?:\s+\w+=[^\s]+)*)/, (open) =>
      open.replace(/\s+v=[^\s]+/, ""),
    ),
  );
}

export function applyCiProjectionBodyUpdate(
  body: string,
  nextCell: string,
  headSha: string,
  version: number,
  options?: CiProjectionBodyOptions & { readonly actionPhrase?: string | null },
): ApplyCiProjectionBodyResult | null {
  const decision = decideCiProjectionBodyUpdate(body, headSha, version, options);
  if (decision.kind === "reject") return null;
  if (decision.kind === "current") return { body, kind: "current" };

  let next = body.replace(CI_SUMMARY_CELL_RE, () => nextCell);
  if (options?.actionPhrase != null && options.actionPhrase.length > 0) {
    next = replaceActionPhrase(next, options.actionPhrase);
  }
  if (next === body) return { body, kind: "current" };
  if (stripCiSummaryVersion(next) === stripCiSummaryVersion(body)) {
    return { body, kind: "current" };
  }
  return { body: next, kind: "updated" };
}

export function formatReviewActionLineCiStatus(summary: CiSummary | null | undefined): string {
  if (summary == null) return "CI has not started";
  switch (summary.status) {
    case "passing":
      return "CI is passing";
    case "failing":
      return "CI is failing";
    case "pending":
      return "CI is pending";
    case "unavailable":
      return "CI is unavailable";
    case "none":
      return "No CI checks ran on this head";
  }
  throw new Error(`Unhandled CI status: ${String(summary.status satisfies never)}`);
}

export function renderReviewActionLineCiStatus(summary: CiSummary | null | undefined): string {
  return renderCiActionPhrase(formatReviewActionLineCiStatus(summary));
}

export const CI_SUMMARY_CELL_START = "<!-- pr-agent:ci-summary -->";
export const CI_SUMMARY_CELL_END = "<!-- /pr-agent:ci-summary -->";

export type CiSummarySections = {
  readonly headline: string;
  readonly failures: readonly CiFailureDetail[];
  readonly permissionNote?: string;
};

function sanitizeFailureDetail(failure: CiFailureDetail): CiFailureDetail {
  const safeUrl = sanitizeCiSummaryUrl(failure.url);
  return {
    name: egressGateway.sanitizeText("ci_summary", failure.name),
    reason: egressGateway.sanitizeText("ci_summary", failure.reason),
    fixHint: egressGateway.sanitizeText("ci_summary", failure.fixHint),
    ...(safeUrl != null ? { url: safeUrl } : {}),
  };
}

export function selectCiSummarySections(summary: CiSummary): CiSummarySections {
  const failures =
    summary.status === "failing" && summary.failures.length > 0
      ? summary.failures.slice(0, REVIEW_CI_SUMMARY_MAX_FAILURES).map(sanitizeFailureDetail)
      : [];
  const rawPermissionNote = summary.permissionNote?.trim();
  const permissionNote =
    rawPermissionNote != null && rawPermissionNote.length > 0
      ? egressGateway.sanitizeText("ci_summary", rawPermissionNote)
      : undefined;
  return {
    headline: egressGateway.sanitizeText("ci_summary", summary.headline),
    failures,
    ...(permissionNote != null && permissionNote.length > 0 ? { permissionNote } : {}),
  };
}

export function formatCiSummaryPlainText(summary: CiSummary): string {
  const sections = selectCiSummarySections(summary);
  const parts: string[] = [sections.headline];
  for (const failure of sections.failures) {
    const lines = [failure.name];
    if (failure.url != null && failure.url.length > 0) lines.push(failure.url);
    lines.push(failure.reason, failure.fixHint);
    parts.push(lines.join("\n"));
  }
  if (sections.permissionNote != null) parts.push(sections.permissionNote);
  return parts.join("\n\n");
}

export function renderCiSummaryCell(
  summary: CiSummary,
  headSha?: string,
  version?: number,
): string {
  const sections = selectCiSummarySections(summary);
  const parts: string[] = [escapeTablePlainCell(sections.headline)];
  for (const failure of sections.failures) {
    const nameHtml =
      failure.url != null
        ? renderTableLink(failure.name, failure.url)
        : `<strong>${escapeTableHtml(failure.name)}</strong>`;
    parts.push(
      `${nameHtml}<br>${escapeTablePlainCell(failure.reason)}<br>${renderTableEm(failure.fixHint)}`,
    );
  }
  if (sections.permissionNote != null) parts.push(renderTableEm(sections.permissionNote));
  const inner = parts.join("<br><br>");
  let start = CI_SUMMARY_CELL_START;
  if (headSha != null && headSha.length > 0) {
    start =
      version != null
        ? `<!-- pr-agent:ci-summary head=${headSha} v=${version} fmt=${CI_PROJECTION_FORMAT} -->`
        : `<!-- pr-agent:ci-summary head=${headSha} fmt=${CI_PROJECTION_FORMAT} -->`;
  }
  return `${start}${inner}${CI_SUMMARY_CELL_END}`;
}

export type RenderableCiSummary = CiSummary & {
  readonly status: "passing" | "failing" | "pending" | "unavailable" | "none";
};

export function shouldRenderCiSummaryRow(
  summary: CiSummary | null | undefined,
): summary is RenderableCiSummary {
  return summary != null;
}

export function shouldIncludeCiInAgentFixPrompt(
  summary: CiSummary | null | undefined,
): summary is Exclude<RenderableCiSummary, { status: "none" }> {
  return shouldRenderCiSummaryRow(summary) && summary.status !== "none";
}

const CI_ROLLUP_RE =
  /<!--\s*pr-agent:ci-rollup((?:\s+\w+=[^\s]+)*)\s*-->[\s\S]*?<!--\s*\/pr-agent:ci-rollup\s*-->/;

export type CiRollupMarker = {
  readonly head: string | null;
  readonly version: number;
};

export function renderCiRollupMarker(headSha: string, version: number, rollup: CiRollup): string {
  return `<!-- pr-agent:ci-rollup head=${headSha} v=${version} -->${rollup}<!-- /pr-agent:ci-rollup -->`;
}

export function parseCiRollupMarker(body: string): CiRollupMarker | null {
  const match = CI_ROLLUP_RE.exec(body);
  if (match == null) return null;
  return markerHeadVersion(attrsFromMatch(match[1]));
}

export function shouldReplaceCiRollupMarker(
  body: string,
  headSha: string,
  version: number,
): boolean {
  const marker = parseCiRollupMarker(body);
  if (marker == null) return false;
  if (marker.head != null && marker.head !== headSha) return false;
  return marker.version < version;
}

export function replaceCiRollupMarkerIfNewer(
  body: string,
  nextMarker: string,
  headSha: string,
  version: number,
): string | null {
  if (!shouldReplaceCiRollupMarker(body, headSha, version)) return null;
  const next = body.replace(CI_ROLLUP_RE, () => nextMarker);
  return next === body ? null : next;
}

export type VerificationFailureSurface = "ci_cell" | "stub_line";

export type VerificationFailureReason = "generic" | "billing" | "auth";

export function parseVerificationFailureReason(value: unknown): VerificationFailureReason {
  if (value === "billing" || value === "auth") return value;
  return "generic";
}

export function verificationFailureTextForReason(
  reason: VerificationFailureReason = "generic",
): string {
  switch (reason) {
    case "billing":
      return VERIFICATION_BILLING_FAILURE_TEXT;
    case "auth":
      return VERIFICATION_AUTH_FAILURE_TEXT;
    case "generic":
      return VERIFICATION_FAILURE_TEXT;
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

export function renderVerificationFailureBlock(
  reason: VerificationFailureReason = "generic",
): string {
  return `${VERIFICATION_FAILURE_START}${verificationFailureTextForReason(reason)}${VERIFICATION_FAILURE_END}`;
}

export function injectVerificationFailureIntoCiCell(body: string, block: string): string {
  if (body.includes(VERIFICATION_FAILURE_START) || !CI_SUMMARY_CELL_RE.test(body)) return body;
  return body.replace(CI_SUMMARY_CELL_END, () => `${block}${CI_SUMMARY_CELL_END}`);
}

export const ciSummaryLlmSchema = v.object({
  headline: v.pipe(v.string(), v.minLength(1), v.maxLength(REVIEW_CI_SUMMARY_HEADLINE_MAX_CHARS)),
  failures: v.pipe(
    v.array(
      v.object({
        name: v.pipe(v.string(), v.minLength(1)),
        reason: v.pipe(v.string(), v.minLength(1), v.maxLength(REVIEW_CI_SUMMARY_REASON_MAX_CHARS)),
        fixHint: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(REVIEW_CI_SUMMARY_FIX_HINT_MAX_CHARS),
        ),
      }),
    ),
    v.maxLength(REVIEW_CI_SUMMARY_MAX_FAILURES),
  ),
});
export type CiSummaryLlmFields = v.InferOutput<typeof ciSummaryLlmSchema>;

export const DEPRECATION_NOISE_RE =
  /\b(Node\.js\s*20\s+is\s+deprecated|actions\/[\w-]+@[\w./-]+\s+.*Node\.js|The following actions target Node\.js|Node\.js\s+\d+\s+actions?\s+are\s+deprecated)\b/i;

export const ERROR_SIGNAL_RE =
  /\b(error|failed|failure|FAIL|AssertionError|TypeError|ENOENT|ELIFECYCLE|✖|✗|×|format issues|Process completed with exit code [1-9])\b/i;

export const FAILED_STEP_MARKERS = [
  /^##\[error\]/i,
  /^##\[group\].*(fail|error)/i,
  /Process completed with exit code [1-9]/i,
  /^Error:/i,
  /Format issues found/i,
  /\d+\s+failed/i,
];

export function isDeprecationNoiseLine(line: string): boolean {
  return DEPRECATION_NOISE_RE.test(line);
}

export function lineHasCiErrorSignal(line: string): boolean {
  if (isDeprecationNoiseLine(line)) return false;
  return FAILED_STEP_MARKERS.some((re) => re.test(line)) || ERROR_SIGNAL_RE.test(line);
}

export function rawLogIntakeCap(
  perJobMaxChars: number = REVIEW_CI_SUMMARY_LOG_PER_JOB_MAX_CHARS,
): number {
  return perJobMaxChars * REVIEW_CI_SUMMARY_LOG_RAW_TAIL_MULTIPLE;
}

function lastCiErrorLineRange(raw: string): { start: number; end: number } | null {
  let end = raw.length;
  while (end > 0) {
    const newline = raw.lastIndexOf("\n", end - 1);
    const start = newline + 1;
    if (lineHasCiErrorSignal(raw.slice(start, end))) {
      return { start, end: end < raw.length ? end + 1 : end };
    }
    if (newline < 0) break;
    end = newline;
  }
  return null;
}

function textHasCiErrorSignal(text: string): boolean {
  if (text.length === 0) return false;
  let from = 0;
  while (from < text.length) {
    const newline = text.indexOf("\n", from);
    const end = newline === -1 ? text.length : newline;
    if (lineHasCiErrorSignal(text.slice(from, end))) return true;
    if (newline === -1) break;
    from = newline + 1;
  }
  return false;
}

export function boundRawLogIntake(
  raw: string,
  perJobMaxChars: number = REVIEW_CI_SUMMARY_LOG_PER_JOB_MAX_CHARS,
): string {
  const cap = rawLogIntakeCap(perJobMaxChars);
  if (raw.length <= cap) return raw;
  const tail = raw.slice(raw.length - cap);
  if (textHasCiErrorSignal(tail)) return tail;
  const error = lastCiErrorLineRange(raw);
  if (error == null) return tail;
  const start = Math.max(0, error.end - cap);
  return raw.slice(start, start + cap);
}

export type CondensedJobLog = {
  readonly name: string;
  readonly url?: string;
  readonly text: string;
};

export type CondenseCiLogsOptions = {
  readonly maxBytes?: number;
  readonly perJobMaxChars?: number;
};

function collapseBlankLines(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function pushKeptLine(
  kept: string[],
  keptSet: Set<string>,
  state: { head: number; chars: number },
  line: string,
  maxChars: number,
) {
  if (keptSet.has(line)) return;
  kept.push(line);
  keptSet.add(line);
  let nextChars = state.chars + line.length + (state.chars > 0 ? 1 : 0);
  while (kept.length - state.head > 1 && nextChars > maxChars) {
    const dropped = kept[state.head];
    state.head += 1;
    if (dropped == null) break;
    keptSet.delete(dropped);
    nextChars -= dropped.length + 1;
  }
  state.chars = nextChars;
}

export function condenseJobLogText(
  raw: string,
  maxChars: number = REVIEW_CI_SUMMARY_LOG_PER_JOB_MAX_CHARS,
): string {
  const intake = boundRawLogIntake(raw, maxChars);
  const lines = intake.split(/\r?\n/);
  const kept: string[] = [];
  const keptSet = new Set<string>();
  const state = { head: 0, chars: 0 };
  let sawRealError = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (lineHasCiErrorSignal(line)) {
      sawRealError = true;
      const start = Math.max(0, i - 2);
      const end = Math.min(lines.length, i + 6);
      for (let j = start; j < end; j++) {
        const candidate = lines[j] ?? "";
        if (isDeprecationNoiseLine(candidate)) continue;
        pushKeptLine(kept, keptSet, state, candidate, maxChars);
      }
    }
  }

  let condensed: string;
  if (kept.length > state.head) {
    condensed = collapseBlankLines((state.head === 0 ? kept : kept.slice(state.head)).join("\n"));
  } else if (!sawRealError) {
    const tail = lines
      .filter((line) => line.trim().length > 0)
      .slice(-40)
      .filter((line) => !isDeprecationNoiseLine(line));
    condensed =
      tail.length > 0
        ? collapseBlankLines(tail.join("\n"))
        : collapseBlankLines(
            lines
              .filter((line) => line.trim().length > 0)
              .slice(-20)
              .join("\n"),
          );
  } else {
    condensed = "";
  }

  if (condensed.length > maxChars) condensed = condensed.slice(condensed.length - maxChars);
  return redactReviewText(condensed);
}

export function mergeCondensedJobLogs(
  jobs: readonly CondensedJobLog[],
  options: CondenseCiLogsOptions = {},
): string {
  const maxBytes = options.maxBytes ?? REVIEW_CI_SUMMARY_LOG_MAX_BYTES;
  const parts: string[] = [];
  let used = 0;

  for (const job of jobs) {
    const header = `### Job: ${job.name}${job.url != null ? ` (${job.url})` : ""}`;
    const block = `${header}\n${job.text}`.trim();
    const blockBytes = Buffer.byteLength(block, "utf8");
    if (used + blockBytes > maxBytes) {
      const remaining = Math.max(0, maxBytes - used - Buffer.byteLength(header, "utf8") - 1);
      if (remaining < 64) break;
      parts.push(`${header}\n${job.text.slice(0, remaining)}`);
      break;
    }
    parts.push(block);
    used += blockBytes + 2;
  }

  return redactReviewText(parts.join("\n\n"));
}

export function boundCondensedLogBytes(
  text: string,
  maxBytes: number = REVIEW_CI_SUMMARY_LOG_MAX_BYTES,
): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  const buf = Buffer.from(trimmed, "utf8");
  const bounded =
    buf.byteLength <= maxBytes ? trimmed : buf.subarray(buf.byteLength - maxBytes).toString("utf8");
  return redactReviewText(bounded);
}

export function selectEffectiveCiContext(params: {
  readonly jobs: readonly CondensedJobLog[];
  readonly checkOutput?: string;
  readonly maxBytes?: number;
  readonly perJobMaxChars?: number;
}): string {
  const jobs = params.jobs.filter((job) => job.text.trim().length > 0);
  if (jobs.length > 0) return mergeCondensedJobLogs(jobs, { maxBytes: params.maxBytes });
  const checkOutput = params.checkOutput?.trim() ?? "";
  if (checkOutput.length === 0) return "";
  const condensed = condenseJobLogText(checkOutput, params.perJobMaxChars);
  if (condensed.trim().length === 0) return "";
  return boundCondensedLogBytes(condensed, params.maxBytes);
}

export type CiAuthorCheck = {
  readonly key: string;
  readonly name: string;
  readonly failing: boolean;
  readonly url?: string;
};

export type CiAuthorInput = {
  readonly status: Extract<CiSummaryStatus, "passing" | "failing" | "pending" | "none">;
  readonly checks: readonly CiAuthorCheck[];
  readonly condensedLogs: string;
};

export type CiSummaryAuthor = (input: CiAuthorInput) => Promise<CiSummaryLlmFields | null>;

function clampCiSummaryProse(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const limit = Math.max(1, maxChars - 1);
  let slice = trimmed.slice(0, limit);
  const lastCode = slice.charCodeAt(slice.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    slice = slice.slice(0, -1);
  }
  const minBoundary = Math.floor(limit * 0.6);
  const spaceIndex = slice.lastIndexOf(" ");
  if (spaceIndex >= minBoundary) {
    slice = slice.slice(0, spaceIndex);
  }
  const clean = slice.replace(/[\s,;:-]+$/, "");
  return `${clean.length > 0 ? clean : trimmed.slice(0, limit)}…`;
}

function clampCiSummaryLlmCandidate(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const normalized: Record<string, unknown> = { ...value };
  if (typeof normalized.headline === "string") {
    normalized.headline = clampCiSummaryProse(
      normalized.headline,
      REVIEW_CI_SUMMARY_HEADLINE_MAX_CHARS,
    );
  }
  if (Array.isArray(normalized.failures)) {
    normalized.failures = normalized.failures
      .slice(0, REVIEW_CI_SUMMARY_MAX_FAILURES)
      .map((entry) => {
        if (!isRecord(entry)) return entry;
        const item: Record<string, unknown> = { ...entry };
        if (typeof item.reason === "string") {
          item.reason = clampCiSummaryProse(item.reason, REVIEW_CI_SUMMARY_REASON_MAX_CHARS);
        }
        if (typeof item.fixHint === "string") {
          item.fixHint = clampCiSummaryProse(item.fixHint, REVIEW_CI_SUMMARY_FIX_HINT_MAX_CHARS);
        }
        return item;
      });
  }
  return normalized;
}

export function parseCiSummaryLlmText(text: string): CiSummaryLlmFields {
  const value = parseEmbeddedJsonObject(text);
  if (value === undefined) {
    throw new AppError({
      domain: "ci",
      kind: "summary_no_json",
      message: "CI summary LLM response contained no JSON object",
    });
  }
  return v.parse(ciSummaryLlmSchema, clampCiSummaryLlmCandidate(value));
}

export function mergeCiSummaryWithFacts(input: CiAuthorInput, llm: CiSummaryLlmFields): CiSummary {
  const byName = new Map(llm.failures.map((failure) => [failure.name, failure]));
  const failures: CiFailureDetail[] = [];

  if (input.status === "failing") {
    for (const check of input.checks
      .filter((candidate) => candidate.failing)
      .slice(0, REVIEW_CI_SUMMARY_MAX_FAILURES)) {
      const match = byName.get(check.name);
      const safeName = egressGateway.sanitizeText("ci_summary", check.name);
      const safeUrl = sanitizeCiSummaryUrl(check.url);
      failures.push({
        name: safeName,
        reason: clampCiSummaryProse(
          egressGateway.sanitizeText(
            "ci_summary",
            match?.reason ?? "Check failed; see the linked job logs for details.",
          ),
          REVIEW_CI_SUMMARY_REASON_MAX_CHARS,
        ),
        fixHint: clampCiSummaryProse(
          egressGateway.sanitizeText(
            "ci_summary",
            match?.fixHint ??
              `Inspect the failing “${safeName}” check, fix the error, and re-push.`,
          ),
          REVIEW_CI_SUMMARY_FIX_HINT_MAX_CHARS,
        ),
        ...(safeUrl != null ? { url: safeUrl } : {}),
      });
    }
  }

  const headline =
    input.status === "passing"
      ? "✅ All CI is passing"
      : input.status === "pending"
        ? "⏳ CI still running"
        : input.status === "none"
          ? "No CI checks on this head"
          : clampCiSummaryProse(
              egressGateway.sanitizeText("ci_summary", llm.headline),
              REVIEW_CI_SUMMARY_HEADLINE_MAX_CHARS,
            );

  return { status: input.status, headline, failures };
}

export function factsOnlyFailingSummary(input: CiAuthorInput): CiSummary {
  const failing = input.checks.filter((check) => check.failing);
  const nameList = failing
    .slice(0, 3)
    .map((check) => egressGateway.sanitizeText("ci_summary", check.name))
    .join(", ");
  const more = failing.length > 3 ? ` (+${failing.length - 3} more)` : "";
  return {
    status: "failing",
    headline: `❌ CI failing — ${nameList}${more}`,
    failures: failing.slice(0, REVIEW_CI_SUMMARY_MAX_FAILURES).map((check) => {
      const safeName = egressGateway.sanitizeText("ci_summary", check.name);
      const safeUrl = sanitizeCiSummaryUrl(check.url);
      return {
        name: safeName,
        reason: "Check failed; CI log summary was unavailable.",
        fixHint: `Inspect the failing “${safeName}” check, fix the error, and re-push.`,
        ...(safeUrl != null ? { url: safeUrl } : {}),
      };
    }),
  };
}

export type CiAuthorContext = {
  readonly condensedLogs: string;
  readonly permissionNote?: string;
};

export function ciAuthorInputFromFacts(
  checks: Readonly<Record<string, CiCheckFact>>,
  condensedLogs: string,
): CiAuthorInput {
  const facts = Object.values(checks);
  const displayNames = ciCheckFactDisplayNames(facts);
  return {
    status: "failing",
    checks: facts.map((fact) => ({
      key: ciCheckFactStorageKey(fact),
      name: displayNames.get(fact) ?? fact.name,
      failing: isCheckFactFailing(fact),
      ...(fact.url != null ? { url: fact.url } : {}),
    })),
    condensedLogs,
  };
}

const CI_LOG_DOWNLOAD_CONCURRENCY = REVIEW_CI_SUMMARY_LOG_MAX_JOBS;

type CiLogDownloadTarget = {
  readonly jobId: number;
  readonly name: string;
  readonly url?: string;
};

async function downloadCiJobLogsBounded(
  prSurface: PrSurface,
  targets: readonly CiLogDownloadTarget[],
): Promise<{
  readonly jobs: readonly CondensedJobLog[];
  readonly actionsPermissionMissing: boolean;
}> {
  if (targets.length === 0) return { jobs: [], actionsPermissionMissing: false };
  const results = Array.from<Awaited<ReturnType<PrSurface["downloadActionsJobLogs"]>> | undefined>({
    length: targets.length,
  });
  let nextIndex = 0;
  let stopLaunching = false;
  const workerCount = Math.min(CI_LOG_DOWNLOAD_CONCURRENCY, targets.length);
  const errors: unknown[] = [];
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!stopLaunching) {
        const index = nextIndex;
        nextIndex += 1;
        const target = targets[index];
        if (!target) return;
        try {
          const downloaded = await prSurface.downloadActionsJobLogs(target.jobId);
          results[index] = downloaded;
          if (!downloaded.ok && downloaded.reason === "actions_permission") {
            stopLaunching = true;
            return;
          }
        } catch (error) {
          stopLaunching = true;
          errors.push(error);
          return;
        }
      }
    }),
  );
  if (errors.length > 0) throw errors[0];

  const jobs: CondensedJobLog[] = [];
  let actionsPermissionMissing = false;
  for (let i = 0; i < targets.length; i += 1) {
    const downloaded = results[i];
    if (!downloaded) continue;
    if (!downloaded.ok && downloaded.reason === "actions_permission") {
      actionsPermissionMissing = true;
      break;
    }
    if (!downloaded.ok) continue;
    const target = targets[i];
    if (!target) continue;
    jobs.push({
      name: target.name,
      ...(target.url != null ? { url: target.url } : {}),
      text: condenseJobLogText(downloaded.text),
    });
  }
  return { jobs, actionsPermissionMissing };
}

export async function fetchCiAuthorContext(params: {
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly checks: Readonly<Record<string, CiCheckFact>>;
}): Promise<CiAuthorContext> {
  const facts = Object.values(params.checks);
  const displayNames = ciCheckFactDisplayNames(facts);
  const failing = facts.filter(isCheckFactFailing);

  const byCheckRunId = failing
    .filter((fact) => fact.check_run_id != null)
    .slice(0, REVIEW_CI_SUMMARY_LOG_MAX_JOBS)
    .map((fact) => ({
      jobId: fact.check_run_id ?? 0,
      name: displayNames.get(fact) ?? fact.name,
      ...(fact.url != null ? { url: fact.url } : {}),
    }));
  const firstPass = await downloadCiJobLogsBounded(params.prSurface, byCheckRunId);
  let jobs = firstPass.jobs;
  let actionsPermissionMissing = firstPass.actionsPermissionMissing;

  if (jobs.length === 0 && !actionsPermissionMissing) {
    const listed = await params.prSurface.listFailingActionsJobs(params.headSha);
    if (!listed.ok) {
      actionsPermissionMissing = true;
    } else {
      const listedTargets = listed.jobs.slice(0, REVIEW_CI_SUMMARY_LOG_MAX_JOBS).map((job) => ({
        jobId: job.id,
        name: job.name,
        ...(job.htmlUrl != null ? { url: job.htmlUrl } : {}),
      }));
      const secondPass = await downloadCiJobLogsBounded(params.prSurface, listedTargets);
      jobs = secondPass.jobs;
      actionsPermissionMissing = secondPass.actionsPermissionMissing;
    }
  }

  return {
    condensedLogs: selectEffectiveCiContext({ jobs }),
    ...(actionsPermissionMissing ? { permissionNote: REVIEW_CI_SUMMARY_GRANT_ACTIONS } : {}),
  };
}
