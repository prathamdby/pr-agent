import type { ReplyTarget } from "../agentWork/types.ts";
import {
  escapeTableHtml,
  renderKeyValueTable,
  renderTableLink,
  renderTableLocationMeta,
  renderTableStrong,
} from "../github/markdownFormat.ts";
import type { ReviewThreadSnapshot } from "../github/reviewThreadResolution.ts";
import {
  hasHumanReplies,
  neutralizeMarkerEcho,
  parseOwnedReceipts,
  renderFindingRowMarker,
  renderReceipt,
  type FindingId,
  type FindingInventory,
  type FindingSeverity,
  type InventoryCompleteness,
  type InventoryFinding,
} from "./findingMarker.ts";
import type { FindingLedger, ReaffirmedFinding } from "./orchestrator/orchestratorTypes.ts";
import {
  cappedFindingSeverity,
  FINDING_INVENTORY_UNAVAILABLE_NOTE,
  isCheckFailingSeverity,
  type CoverageGapCeiling,
  type ReviewFinding,
} from "./reviewSchema.ts";

export const OVERLAP_WINDOW_LINES = 10;
export const MAX_OVERLAP_ROUNDS = 1;
const NEAREST_SAME_FILE_CANDIDATES = 4;

export type ObservationRelation =
  | { readonly kind: "new" }
  | { readonly kind: "continues"; readonly findingId: FindingId }
  | {
      readonly kind: "distinct_from";
      readonly findingIds: readonly FindingId[];
      readonly reason: string;
    }
  | { readonly kind: "uncertain"; readonly findingIds: readonly FindingId[] };

export type ReconcileObservation = {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly severity: FindingSeverity;
  readonly title: string;
};

export type AcceptedThisRun = {
  readonly id: FindingId;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
  readonly detail?: string;
  readonly url: string;
};

export type OverlapCandidate = {
  readonly findingId: FindingId;
  readonly path: string;
  readonly line: number | null;
  readonly title: string;
  readonly detail?: string;
  readonly state: "open" | "resolved" | "accepted_this_run";
  readonly url: string;
};

export type OverlapQuestion = { readonly candidates: readonly OverlapCandidate[] };

export type ReconcileOutcome =
  | {
      readonly kind: "post_thread";
      readonly id: FindingId;
      readonly reopens?: FindingId;
      readonly relatedLinks: readonly string[];
    }
  | { readonly kind: "reaffirm"; readonly id: FindingId; readonly severity: FindingSeverity }
  | { readonly kind: "promote"; readonly id: FindingId }
  | { readonly kind: "suppressed_dismissed"; readonly id: FindingId }
  | {
      readonly kind: "summary_only";
      readonly id: FindingId;
      readonly reason: "inventory_incomplete" | "unanswered_overlap";
    };

export type ReconcileStep =
  | { readonly outcome: ReconcileOutcome }
  | { readonly question: OverlapQuestion }
  | { readonly rejected: string };

type Positioned = Pick<
  InventoryFinding,
  "path" | "previousPath" | "startLine" | "line" | "positionStale"
>;

type Span = Pick<ReconcileObservation, "file" | "startLine" | "endLine">;

function rangesNear(observation: Span, start: number, end: number): boolean {
  return (
    observation.startLine <= end + OVERLAP_WINDOW_LINES &&
    start <= observation.endLine + OVERLAP_WINDOW_LINES
  );
}

function rangeGap(observation: Span, start: number, end: number): number {
  if (observation.endLine < start) return start - observation.endLine;
  if (end < observation.startLine) return observation.startLine - end;
  return 0;
}

export function overlaps(observation: Span, finding: Positioned): boolean {
  if (finding.path !== observation.file && finding.previousPath !== observation.file) return false;
  if (finding.positionStale || finding.line == null) return true;
  const start = Math.min(finding.startLine ?? finding.line, finding.line);
  return rangesNear(observation, start, Math.max(finding.startLine ?? finding.line, finding.line));
}

function inventoryCandidate(finding: InventoryFinding): OverlapCandidate {
  return {
    findingId: finding.id,
    path: finding.path,
    line: finding.line,
    title: neutralizeMarkerEcho(finding.title),
    ...(finding.detail != null ? { detail: finding.detail } : {}),
    state: finding.state,
    url: finding.url,
  };
}

function acceptedCandidate(accepted: AcceptedThisRun): OverlapCandidate {
  return {
    findingId: accepted.id,
    path: accepted.path,
    line: accepted.startLine,
    title: neutralizeMarkerEcho(accepted.title),
    ...(accepted.detail != null ? { detail: accepted.detail } : {}),
    state: "accepted_this_run",
    url: accepted.url,
  };
}

function acceptedOverlaps(observation: Span, accepted: AcceptedThisRun): boolean {
  return (
    accepted.path === observation.file &&
    rangesNear(observation, accepted.startLine, accepted.endLine)
  );
}

function triggersOverlapQuestion(observation: Span, finding: InventoryFinding): boolean {
  if (finding.state === "open") return overlaps(observation, finding);
  if (finding.aliasOf != null) return false;
  if (finding.positionStale || finding.line == null) return false;
  return overlaps(observation, finding);
}

function retrievalCandidates(
  observation: Span,
  inventory: FindingInventory,
  acceptedThisRun: readonly AcceptedThisRun[],
): OverlapCandidate[] {
  const overlapped = [...inventory.findings.values()]
    .filter((finding) => triggersOverlapQuestion(observation, finding))
    .map(inventoryCandidate);
  const known = new Set(overlapped.map((candidate) => candidate.findingId));
  const ranked: { candidate: OverlapCandidate; gap: number; line: number }[] = [];
  for (const finding of inventory.findings.values()) {
    if (known.has(finding.id) || finding.state !== "open") continue;
    if (finding.path !== observation.file && finding.previousPath !== observation.file) continue;
    if (finding.positionStale || finding.line == null) continue;
    const start = Math.min(finding.startLine ?? finding.line, finding.line);
    const end = Math.max(finding.startLine ?? finding.line, finding.line);
    ranked.push({
      candidate: inventoryCandidate(finding),
      gap: rangeGap(observation, start, end),
      line: start,
    });
  }
  const overlappedAccepted = acceptedThisRun.filter(
    (accepted) => !known.has(accepted.id) && acceptedOverlaps(observation, accepted),
  );
  for (const accepted of overlappedAccepted) known.add(accepted.id);
  for (const accepted of acceptedThisRun) {
    if (known.has(accepted.id) || accepted.path !== observation.file) continue;
    ranked.push({
      candidate: acceptedCandidate(accepted),
      gap: rangeGap(observation, accepted.startLine, accepted.endLine),
      line: accepted.startLine,
    });
  }
  ranked.sort(
    (left, right) =>
      left.gap - right.gap ||
      left.line - right.line ||
      left.candidate.findingId.localeCompare(right.candidate.findingId),
  );
  return [
    ...overlapped,
    ...overlappedAccepted.map(acceptedCandidate),
    ...ranked.slice(0, NEAREST_SAME_FILE_CANDIDATES).map((row) => row.candidate),
  ];
}

export function retrievalCandidateIds(
  observation: Pick<ReconcileObservation, "file" | "startLine" | "endLine">,
  inventory: FindingInventory,
  acceptedThisRun: readonly AcceptedThisRun[],
): readonly FindingId[] {
  return retrievalCandidates(observation, inventory, acceptedThisRun).map(
    (candidate) => candidate.findingId,
  );
}

function answeredIds(relation: ObservationRelation): ReadonlySet<FindingId> {
  switch (relation.kind) {
    case "new":
      return new Set();
    case "continues":
      return new Set([relation.findingId]);
    case "distinct_from":
    case "uncertain":
      return new Set(relation.findingIds);
    default: {
      const exhaustive: never = relation;
      return exhaustive;
    }
  }
}

function continueFinding(params: {
  readonly target: FindingId;
  readonly observation: ReconcileObservation;
  readonly inventory: FindingInventory;
  readonly acceptedThisRun: readonly AcceptedThisRun[];
  readonly retrieved: ReadonlySet<FindingId>;
  readonly complete: boolean;
  readonly mint: () => FindingId;
}): ReconcileStep {
  const { target, observation, inventory } = params;
  const accepted = params.acceptedThisRun.find((entry) => entry.id === target);
  const finding = inventory.findings.get(target);
  if (finding == null && accepted == null) return { rejected: `Unknown finding id ${target}.` };
  const explicitlyContinuableResolved =
    finding != null && finding.state === "resolved" && overlaps(observation, finding);
  if (!params.retrieved.has(target) && !explicitlyContinuableResolved) {
    return { rejected: `Finding ${target} does not overlap this observation.` };
  }
  if (finding == null) {
    return { outcome: { kind: "reaffirm", id: target, severity: observation.severity } };
  }
  const canonicalId = inventory.canonicalOf(target);
  const canonical = canonicalId == null ? undefined : inventory.findings.get(canonicalId);
  if (canonical == null) return { rejected: `Finding ${target} has no canonical finding.` };
  if (canonical.state === "open") {
    if (canonical.source === "summary" && params.complete) {
      return { outcome: { kind: "promote", id: canonical.id } };
    }
    return { outcome: { kind: "reaffirm", id: canonical.id, severity: observation.severity } };
  }
  if (canonical.resolution === "fixed") {
    const id = params.mint();
    if (!params.complete) {
      return { outcome: { kind: "summary_only", id, reason: "inventory_incomplete" } };
    }
    return { outcome: { kind: "post_thread", id, reopens: canonical.id, relatedLinks: [] } };
  }
  return { outcome: { kind: "suppressed_dismissed", id: canonical.id } };
}

export function reconcileObservation(params: {
  readonly observation: ReconcileObservation;
  readonly relation: ObservationRelation;
  readonly inventory: FindingInventory;
  readonly acceptedThisRun: readonly AcceptedThisRun[];
  readonly overlapRoundsLeft: number;
  readonly mint: () => FindingId;
}): ReconcileStep {
  const { observation, relation, inventory, acceptedThisRun } = params;
  const complete = inventory.completeness === "complete";
  const candidates = retrievalCandidates(observation, inventory, acceptedThisRun);
  if (relation.kind === "continues") {
    return continueFinding({
      target: relation.findingId,
      observation,
      inventory,
      acceptedThisRun,
      retrieved: new Set(candidates.map((candidate) => candidate.findingId)),
      complete,
      mint: params.mint,
    });
  }
  const known = new Set([
    ...inventory.findings.keys(),
    ...acceptedThisRun.map((accepted) => accepted.id),
  ]);
  const answered = answeredIds(relation);
  const unknown = [...answered].filter((findingId) => !known.has(findingId));
  if (unknown.length > 0) return { rejected: `Unknown finding ids ${unknown.join(", ")}.` };
  const id = params.mint();
  if (!complete) return { outcome: { kind: "summary_only", id, reason: "inventory_incomplete" } };
  const unanswered = candidates.filter((candidate) => !answered.has(candidate.findingId));
  if (unanswered.length > 0) {
    if (params.overlapRoundsLeft > 0) return { question: { candidates: unanswered } };
    return { outcome: { kind: "summary_only", id, reason: "unanswered_overlap" } };
  }
  const relatedLinks =
    relation.kind === "uncertain"
      ? candidates
          .filter((candidate) => answered.has(candidate.findingId) && candidate.url.length > 0)
          .map((candidate) => candidate.url)
      : [];
  return { outcome: { kind: "post_thread", id, relatedLinks } };
}

export type FindingStatus =
  | "new"
  | "confirmed_at_head"
  | "open_unverified"
  | "outdated_location"
  | "summary_only";

export type CleanedDuplicate = {
  readonly id: FindingId;
  readonly canonicalId: FindingId;
  readonly canonicalUrl: string;
  readonly resolved: boolean;
  readonly threadId?: string;
};

export type FindingRunOutcomes =
  | {
      readonly kind: "reviewed";
      readonly ledger: Pick<FindingLedger, "accepted" | "reaffirmed" | "suppressedDismissedCount">;
      readonly duplicates: readonly CleanedDuplicate[];
    }
  | { readonly kind: "not_reviewed" };

export type FindingViewRow = {
  readonly id: FindingId;
  readonly status: FindingStatus;
  readonly severity: FindingSeverity | "unknown";
  readonly blocking: boolean;
  readonly held: InventoryFinding | null;
  readonly observedThisRun: boolean;
};

export type FindingView = {
  readonly completeness: InventoryCompleteness;
  readonly rows: readonly FindingViewRow[];
  readonly blockingCount: number;
  readonly suppressedDismissedCount: number;
  readonly duplicates: readonly CleanedDuplicate[];
};

export type FindingCheckConclusion = "failure" | "neutral" | "success";

export type FindingCheck = {
  readonly conclusion: FindingCheckConclusion;
  readonly blockingCount: number;
};

const SEVERITY_ORDER: readonly (FindingSeverity | "unknown")[] = [
  "P0",
  "P1",
  "P2",
  "P3",
  "unknown",
];
const CARRIED_TITLE_MAX_CHARS = 80;

function severityRank(severity: FindingSeverity | "unknown"): number {
  return SEVERITY_ORDER.indexOf(severity);
}

export function higherSeverity(
  left: FindingSeverity | "unknown",
  right: FindingSeverity | "unknown",
): FindingSeverity | "unknown" {
  return severityRank(left) <= severityRank(right) ? left : right;
}

export function severityWithinRunCap(
  severity: ReviewFinding["severity"],
  params: {
    readonly testsLens: boolean;
    readonly anchorPath: string;
    readonly heldPath?: string;
    readonly judged: boolean;
    readonly coverageGapCeiling?: CoverageGapCeiling;
  },
): ReviewFinding["severity"] {
  const capped = cappedFindingSeverity({
    severity,
    testsLens: params.testsLens,
    anchorPath: params.anchorPath,
    judged: params.judged,
    coverageGapCeiling: params.coverageGapCeiling,
  });
  if (params.heldPath == null || params.heldPath === params.anchorPath) return capped;
  return cappedFindingSeverity({
    severity: capped,
    testsLens: params.testsLens,
    anchorPath: params.heldPath,
    judged: params.judged,
    coverageGapCeiling: params.coverageGapCeiling,
  });
}

export function cappedReaffirmedSeverity(params: {
  readonly held: FindingSeverity | "unknown" | undefined;
  readonly observed: ReviewFinding["severity"];
  readonly testsLens: boolean;
  readonly anchorPath: string;
  readonly heldPath?: string;
  readonly judged: boolean;
  readonly coverageGapCeiling?: CoverageGapCeiling;
}): ReviewFinding["severity"] {
  const merged =
    params.held == null ? params.observed : higherSeverity(params.held, params.observed);
  const severity = merged === "unknown" ? params.observed : merged;
  return severityWithinRunCap(severity, params);
}

function viewRow(
  id: FindingId,
  status: FindingStatus,
  severity: FindingSeverity | "unknown",
  held: InventoryFinding | null,
  observedThisRun: boolean,
  checkFailSeverity: ReviewFinding["severity"],
): FindingViewRow {
  return {
    id,
    status,
    severity,
    blocking: severity !== "unknown" && isCheckFailingSeverity(severity, checkFailSeverity),
    held,
    observedThisRun,
  };
}

function runRows(
  inventory: FindingInventory,
  ledger: Extract<FindingRunOutcomes, { kind: "reviewed" }>["ledger"],
  checkFailSeverity: ReviewFinding["severity"],
): FindingViewRow[] {
  const rows = new Map<FindingId, FindingViewRow>();
  for (const accepted of ledger.accepted) {
    if (rows.has(accepted.findingId)) continue;
    rows.set(
      accepted.findingId,
      viewRow(
        accepted.findingId,
        accepted.kind === "summary_only" ? "summary_only" : "new",
        accepted.placement.finding.severity,
        null,
        true,
        checkFailSeverity,
      ),
    );
  }
  for (const entry of ledger.reaffirmed) {
    const held = inventory.findings.get(entry.id);
    if (rows.has(entry.id) || held == null || held.state !== "open") continue;
    rows.set(
      entry.id,
      viewRow(
        entry.id,
        held.source === "thread" ? "confirmed_at_head" : "summary_only",
        higherSeverity(held.severity, entry.severity),
        held,
        true,
        checkFailSeverity,
      ),
    );
  }
  return [...rows.values()];
}

function carriedStatus(finding: InventoryFinding): FindingStatus {
  if (finding.source === "summary") return "summary_only";
  return finding.positionStale ? "outdated_location" : "open_unverified";
}

function compareCarried(left: InventoryFinding, right: InventoryFinding): number {
  return (
    severityRank(left.severity) - severityRank(right.severity) ||
    left.path.localeCompare(right.path) ||
    (left.line ?? 0) - (right.line ?? 0) ||
    left.id.localeCompare(right.id)
  );
}

function canonicalAfterCleanup(
  inventory: FindingInventory,
  cleanedTo: ReadonlyMap<FindingId, FindingId>,
  start: FindingId,
): FindingId | null {
  const seen = new Set<FindingId>();
  let current = start;
  while (!seen.has(current)) {
    seen.add(current);
    const next = cleanedTo.get(current) ?? inventory.findings.get(current)?.aliasOf;
    if (next == null) return current;
    current = next;
  }
  return null;
}

function openCopySeverities(
  inventory: FindingInventory,
  cleaned: readonly CleanedDuplicate[],
): Map<FindingId, FindingSeverity | "unknown"> {
  const cleanedTo = new Map(cleaned.map((duplicate) => [duplicate.id, duplicate.canonicalId]));
  const closedIds = new Set(
    cleaned.filter((duplicate) => duplicate.resolved).map((duplicate) => duplicate.id),
  );
  const severities = new Map<FindingId, FindingSeverity | "unknown">();
  for (const finding of inventory.findings.values()) {
    if (finding.state !== "open" || closedIds.has(finding.id)) continue;
    if (finding.aliasOf == null && !cleanedTo.has(finding.id)) continue;
    const canonicalId = canonicalAfterCleanup(inventory, cleanedTo, finding.id);
    if (canonicalId == null) continue;
    severities.set(
      canonicalId,
      higherSeverity(severities.get(canonicalId) ?? "unknown", finding.severity),
    );
  }
  return severities;
}

function unresolvedSameIdCopies(
  inventory: FindingInventory,
  duplicates: readonly CleanedDuplicate[],
) {
  const resolvedThreads = new Set(
    duplicates.flatMap((duplicate) =>
      duplicate.resolved && duplicate.threadId != null ? [duplicate.threadId] : [],
    ),
  );
  const severities = new Map<FindingId, FindingSeverity | "unknown">();
  const exemplars = new Map<FindingId, InventoryFinding>();
  for (const copy of inventory.sameIdCopies) {
    if (copy.state !== "open" || copy.source !== "thread" || copy.severity === "unknown") continue;
    if (copy.threadId != null && resolvedThreads.has(copy.threadId)) continue;
    const severity = higherSeverity(severities.get(copy.id) ?? "unknown", copy.severity);
    severities.set(copy.id, severity);
    const current = exemplars.get(copy.id);
    if (current == null || higherSeverity(current.severity, copy.severity) === copy.severity)
      exemplars.set(copy.id, copy);
  }
  return { severities, exemplars };
}

export function buildFindingView(
  inventory: FindingInventory,
  outcomes: FindingRunOutcomes,
  checkFailSeverity: ReviewFinding["severity"],
): FindingView {
  const duplicates = outcomes.kind === "reviewed" ? outcomes.duplicates : [];
  const cleaned = duplicates.filter(
    (duplicate) => inventory.findings.get(duplicate.id)?.url !== duplicate.canonicalUrl,
  );
  const cleanedIds = new Set(cleaned.map((duplicate) => duplicate.id));
  const copySeverities = openCopySeverities(inventory, cleaned);
  const sameIdCopies = unresolvedSameIdCopies(inventory, duplicates);
  for (const [id, severity] of sameIdCopies.severities) {
    const current = copySeverities.get(id);
    copySeverities.set(id, current == null ? severity : higherSeverity(current, severity));
  }
  const reaffirmedById = new Map<FindingId, ReaffirmedFinding>();
  const acceptedIds = new Set<FindingId>();
  if (outcomes.kind === "reviewed") {
    for (const entry of outcomes.ledger.reaffirmed) reaffirmedById.set(entry.id, entry);
    for (const entry of outcomes.ledger.accepted) acceptedIds.add(entry.findingId);
  }
  const observed = (
    outcomes.kind === "reviewed" ? runRows(inventory, outcomes.ledger, checkFailSeverity) : []
  ).filter((row) => !cleanedIds.has(row.id));
  const observedIds = new Set(observed.map((row) => row.id));
  const carried = [...inventory.findings.values()]
    .filter(
      (finding) =>
        finding.state === "open" &&
        finding.aliasOf == null &&
        !observedIds.has(finding.id) &&
        !cleanedIds.has(finding.id) &&
        (finding.source === "thread" || outcomes.kind === "not_reviewed"),
    )
    .toSorted(compareCarried)
    .map((finding) =>
      viewRow(
        finding.id,
        carriedStatus(finding),
        finding.severity,
        finding,
        false,
        checkFailSeverity,
      ),
    );
  const presentIds = new Set([...observed, ...carried].map((row) => row.id));
  const carriedCopies = [...sameIdCopies.exemplars.values()]
    .filter((copy) => {
      const severity = sameIdCopies.severities.get(copy.id) ?? copy.severity;
      return (
        !presentIds.has(copy.id) &&
        severity !== "unknown" &&
        isCheckFailingSeverity(severity, checkFailSeverity)
      );
    })
    .toSorted(compareCarried)
    .map((copy) =>
      viewRow(
        copy.id,
        carriedStatus(copy),
        sameIdCopies.severities.get(copy.id) ?? copy.severity,
        copy,
        false,
        checkFailSeverity,
      ),
    );
  const rows = [...observed, ...carried, ...carriedCopies].map((row) => {
    const copySeverity = copySeverities.get(row.id);
    const merged = copySeverity == null ? row.severity : higherSeverity(row.severity, copySeverity);
    const entry = acceptedIds.has(row.id) ? undefined : reaffirmedById.get(row.id);
    const severity =
      entry == null || merged === "unknown"
        ? merged
        : severityWithinRunCap(merged, {
            testsLens: entry.source === "tests",
            anchorPath: entry.placement.finding.file,
            ...(row.held == null ? {} : { heldPath: row.held.path }),
            judged: entry.judged !== false,
            ...(entry.coverageGapCeiling == null
              ? {}
              : { coverageGapCeiling: entry.coverageGapCeiling }),
          });
    return severity === row.severity
      ? row
      : viewRow(row.id, row.status, severity, row.held, row.observedThisRun, checkFailSeverity);
  });
  return {
    completeness: inventory.completeness,
    rows,
    blockingCount: rows.filter((row) => row.blocking).length,
    suppressedDismissedCount:
      outcomes.kind === "reviewed" ? outcomes.ledger.suppressedDismissedCount : 0,
    duplicates,
  };
}

export function checkConclusion(view: FindingView): FindingCheckConclusion {
  if (view.blockingCount > 0) return "failure";
  return view.completeness === "complete" ? "success" : "neutral";
}

export function findingCheck(view: FindingView): FindingCheck {
  return { conclusion: checkConclusion(view), blockingCount: view.blockingCount };
}

function statusLabel(status: FindingStatus): string {
  switch (status) {
    case "new":
      return "New";
    case "confirmed_at_head":
      return "Confirmed at head";
    case "open_unverified":
      return "Open, not rechecked";
    case "outdated_location":
      return "Outdated location";
    case "summary_only":
      return "Summary only";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

function locationLabel(finding: InventoryFinding): string {
  if (finding.line == null) return "line unknown";
  if (finding.startLine == null || finding.startLine === finding.line)
    return `line ${finding.line}`;
  return `lines ${finding.startLine}-${finding.line}`;
}

export function truncateWithEllipsis(title: string, maxChars: number): string {
  return title.length <= maxChars ? title : `${title.slice(0, maxChars - 1)}…`;
}

export function findingSeverityLabel(severity: FindingSeverity | "unknown"): string {
  return severity === "unknown" ? "Unrated" : severity;
}

export function renderCarriedFindingCell(row: FindingViewRow, finding: InventoryFinding): string {
  const label = finding.fileDeleted
    ? `${statusLabel(row.status)}, file deleted`
    : statusLabel(row.status);
  const marker =
    finding.source === "summary" && finding.lens !== "unknown" && finding.severity !== "unknown"
      ? renderFindingRowMarker({
          id: finding.id,
          lens: finding.lens,
          severity: finding.severity,
          path: finding.path,
          line: finding.line,
          title: finding.title,
          ...(finding.reopens != null ? { reopens: finding.reopens } : {}),
        })
      : "";
  return `${renderTableLink(truncateWithEllipsis(finding.title, CARRIED_TITLE_MAX_CHARS), finding.url)}<br>${renderTableLocationMeta(label, finding.path, locationLabel(finding))}${marker}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function threadLinks(duplicates: readonly CleanedDuplicate[]): string {
  return [...new Set(duplicates.map((duplicate) => duplicate.canonicalUrl))]
    .map((url) => `[thread](${url})`)
    .join(", ");
}

export function renderResolvedThisRun(view: FindingView): string {
  const resolved = view.duplicates.filter((duplicate) => duplicate.resolved);
  const linked = view.duplicates.filter((duplicate) => !duplicate.resolved);
  const parts: string[] = [];
  if (resolved.length > 0) {
    parts.push(
      `Resolved this run: ${plural(resolved.length, "duplicate")} (tracked in ${threadLinks(resolved)}).`,
    );
  }
  if (linked.length > 0) {
    parts.push(
      `Linked ${plural(linked.length, "discussed duplicate")} to ${threadLinks(linked)} and left ${linked.length === 1 ? "it" : "them"} open.`,
    );
  }
  if (view.suppressedDismissedCount > 0) {
    parts.push(
      `${plural(view.suppressedDismissedCount, "observation")} matched dismissed findings.`,
    );
  }
  return parts.join(" ");
}

function findingsHeading(view: FindingView): string {
  return `${renderTableStrong("Findings")} · ${view.rows.length} open · ${view.blockingCount} blocking`;
}

type ListedRow = readonly [FindingViewRow, InventoryFinding];

function sectionBody(view: FindingView, rows: readonly ListedRow[], omitted: number): string {
  const parts = [findingsHeading(view), ""];
  if (rows.length > 0) {
    parts.push(
      renderKeyValueTable(
        rows.map(([row, finding]) => [
          renderTableStrong(findingSeverityLabel(row.severity)),
          renderCarriedFindingCell(row, finding),
        ]),
      ),
    );
  }
  if (omitted > 0) {
    parts.push("", escapeTableHtml(`${omitted} more open findings are listed on their threads.`));
  }
  if (view.completeness !== "complete") parts.push("", FINDING_INVENTORY_UNAVAILABLE_NOTE);
  return parts.join("\n").trimEnd();
}

export function largestFittingBody(
  maxLimit: number,
  maxBodyChars: number,
  render: (limit: number) => string,
): string | null {
  let lo = 0;
  let hi = maxLimit;
  let best: string | null = null;
  while (lo <= hi) {
    const limit = Math.floor((lo + hi) / 2);
    const body = render(limit);
    if (body.length <= maxBodyChars) {
      best = body;
      lo = limit + 1;
    } else {
      hi = limit - 1;
    }
  }
  return best;
}

export function renderFindingsSection(view: FindingView, budgetChars: number): string {
  const budget = Math.max(0, budgetChars);
  if (view.rows.length === 0) {
    const note = view.completeness === "complete" ? "" : FINDING_INVENTORY_UNAVAILABLE_NOTE;
    return note.length <= budget ? note : "";
  }
  const listed = view.rows.flatMap((row): ListedRow[] =>
    row.held == null || row.observedThisRun ? [] : [[row, row.held]],
  );
  const withLimits = (droppableLimit: number, durableLimit: number): string => {
    let droppableLeft = droppableLimit;
    let durableLeft = durableLimit;
    const rows = listed.filter(([, finding]) => {
      if (finding.source === "summary") {
        durableLeft -= 1;
        return durableLeft >= 0;
      }
      droppableLeft -= 1;
      return droppableLeft >= 0;
    });
    return sectionBody(view, rows, listed.length - rows.length);
  };
  const durableCount = listed.filter(([, finding]) => finding.source === "summary").length;
  const droppableCount = listed.length - durableCount;
  return (
    largestFittingBody(droppableCount, budget, (limit) => withLimits(limit, durableCount)) ??
    largestFittingBody(durableCount - 1, budget, (limit) => withLimits(0, limit)) ??
    ""
  );
}

export type DuplicateCleanupRefusal =
  | "inventory_incomplete"
  | "too_few"
  | "unknown_finding"
  | "not_open"
  | "not_thread"
  | "comments_incomplete"
  | "aliased"
  | "different_file"
  | "not_overlapping";

export type DuplicateCleanupEntry = {
  readonly finding: InventoryFinding;
  readonly resolve: boolean;
};

export type DuplicateCleanupPlan = {
  readonly canonical: InventoryFinding;
  readonly duplicates: readonly DuplicateCleanupEntry[];
};

export type DuplicateCleanupStep = {
  readonly kind: "duplicate_reply" | "duplicate_resolve";
  readonly duplicateId: FindingId;
  readonly canonicalId: FindingId;
  readonly threadId: string;
};

export type DuplicateCleanupOutcome = {
  readonly duplicateId: FindingId;
  readonly canonicalId: FindingId;
  readonly canonicalUrl: string;
  readonly outcome: "resolved" | "linked" | "skipped";
};

export type DuplicateCleanupSurface = {
  readonly prNumber: number;
  readonly getBotLogin: () => Promise<string>;
  readonly getReviewThread: (threadNodeId: string) => Promise<ReviewThreadSnapshot | null>;
  readonly replyAt: (
    target: Extract<ReplyTarget, { readonly kind: "inlineReviewThread" }>,
    body: string,
  ) => Promise<unknown>;
  readonly resolveInlineReviewThread: (threadNodeId: string) => Promise<void>;
};

export type DuplicateCleanupDeps = {
  readonly surface: DuplicateCleanupSurface;
  readonly withThreadLock: <T>(apply: () => Promise<T>) => Promise<T>;
  readonly publishStep: (step: DuplicateCleanupStep, mutate: () => Promise<void>) => Promise<void>;
};

function compareAge(left: InventoryFinding, right: InventoryFinding): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return (left.rootCommentId ?? 0) - (right.rootCommentId ?? 0);
}

export function selectCanonical(group: readonly InventoryFinding[]): InventoryFinding {
  const [first] = group.toSorted(
    (left, right) =>
      Number(left.aliasOf != null) - Number(right.aliasOf != null) ||
      Number(right.hasHumanReplies) - Number(left.hasHumanReplies) ||
      compareAge(left, right),
  );
  if (first == null) throw new Error("duplicate group is empty");
  return first;
}

function memberRefusal(
  finding: InventoryFinding,
  groupIds: ReadonlySet<FindingId>,
): DuplicateCleanupRefusal | null {
  if (finding.state !== "open") return "not_open";
  if (finding.source !== "thread" || finding.threadId == null || finding.rootCommentId == null) {
    return "not_thread";
  }
  if (!finding.commentsComplete) return "comments_incomplete";
  if (finding.aliasOf != null && !groupIds.has(finding.aliasOf)) return "aliased";
  return null;
}

function placementRefusal(
  canonical: InventoryFinding,
  duplicate: InventoryFinding,
): DuplicateCleanupRefusal | null {
  if (duplicate.path !== canonical.path) return "different_file";
  if (canonical.positionStale || canonical.line == null) return null;
  const span = {
    file: canonical.path,
    startLine: Math.min(canonical.startLine ?? canonical.line, canonical.line),
    endLine: Math.max(canonical.startLine ?? canonical.line, canonical.line),
  };
  return overlaps(span, duplicate) ? null : "not_overlapping";
}

function cleanupEntries(
  canonical: InventoryFinding,
  members: readonly InventoryFinding[],
): DuplicateCleanupEntry[] {
  return members
    .filter((member) => member !== canonical)
    .toSorted(compareAge)
    .map((finding) => ({ finding, resolve: !finding.hasHumanReplies }));
}

export function planDuplicateCleanup(
  ids: readonly FindingId[],
  inventory: FindingInventory,
): DuplicateCleanupPlan | { readonly refused: DuplicateCleanupRefusal } {
  if (inventory.completeness !== "complete") return { refused: "inventory_incomplete" };
  const groupIds = new Set(ids);
  if (groupIds.size < 2) return { refused: "too_few" };
  const members: InventoryFinding[] = [];
  for (const id of groupIds) {
    const finding = inventory.findings.get(id);
    if (finding == null) return { refused: "unknown_finding" };
    members.push(finding);
  }
  for (const member of members) {
    const refused = memberRefusal(member, groupIds);
    if (refused != null) return { refused };
  }
  const canonical = selectCanonical(members);
  if (canonical.aliasOf != null) return { refused: "aliased" };
  for (const member of members) {
    if (member === canonical) continue;
    const refused = placementRefusal(canonical, member);
    if (refused != null) return { refused };
  }
  return { canonical, duplicates: cleanupEntries(canonical, members) };
}

export function planSameIdCleanup(inventory: FindingInventory): DuplicateCleanupPlan[] {
  if (inventory.completeness !== "complete") return [];
  const copiesById = new Map<FindingId, InventoryFinding[]>();
  for (const copy of inventory.sameIdCopies) {
    if (copy.state !== "open" || copy.threadId == null || copy.rootCommentId == null) continue;
    if (!copy.commentsComplete) continue;
    copiesById.set(copy.id, [...(copiesById.get(copy.id) ?? []), copy]);
  }
  return [...copiesById].flatMap(([id, copies]) => {
    const canonical = inventory.findings.get(id);
    if (canonical == null || canonical.source !== "thread") return [];
    return [{ canonical, duplicates: cleanupEntries(canonical, copies) }];
  });
}

function hasDuplicateReceipt(
  thread: ReviewThreadSnapshot,
  botLogin: string,
  duplicateId: FindingId,
  canonicalId: FindingId,
): boolean {
  return parseOwnedReceipts(thread.comments, botLogin).some(
    (receipt) =>
      receipt.kind === "duplicate" &&
      receipt.id === duplicateId &&
      receipt.canonical === canonicalId,
  );
}

export async function duplicateStepApplied(
  surface: Pick<DuplicateCleanupSurface, "getBotLogin" | "getReviewThread">,
  step: DuplicateCleanupStep,
): Promise<boolean> {
  const [botLogin, thread] = await Promise.all([
    surface.getBotLogin(),
    surface.getReviewThread(step.threadId),
  ]);
  if (thread == null) return false;
  return step.kind === "duplicate_resolve"
    ? thread.isResolved
    : hasDuplicateReceipt(thread, botLogin, step.duplicateId, step.canonicalId);
}

function resolvable(thread: ReviewThreadSnapshot, botLogin: string): boolean {
  return thread.commentsComplete && !hasHumanReplies(thread, botLogin);
}

function duplicateReplyBody(entry: DuplicateCleanupEntry, plan: DuplicateCleanupPlan): string {
  const action = entry.resolve
    ? "Resolving this copy."
    : "Leaving this copy open because it has replies.";
  const receipt = renderReceipt({
    kind: "duplicate",
    id: entry.finding.id,
    canonical: plan.canonical.id,
  });
  return `Tracked in ${plan.canonical.url}. ${action}\n\n${receipt}`;
}

async function cleanEntry(
  plan: DuplicateCleanupPlan,
  entry: DuplicateCleanupEntry,
  deps: DuplicateCleanupDeps,
): Promise<DuplicateCleanupOutcome["outcome"]> {
  const { threadId, rootCommentId } = entry.finding;
  if (threadId == null || rootCommentId == null) return "skipped";
  const step = (kind: DuplicateCleanupStep["kind"]): DuplicateCleanupStep => ({
    kind,
    duplicateId: entry.finding.id,
    canonicalId: plan.canonical.id,
    threadId,
  });
  return deps.withThreadLock(async () => {
    const botLogin = await deps.surface.getBotLogin();
    const before = await deps.surface.getReviewThread(threadId);
    if (before == null || before.isResolved) return "skipped";
    const receipted = hasDuplicateReceipt(before, botLogin, entry.finding.id, plan.canonical.id);
    const resolve = entry.resolve && resolvable(before, botLogin);
    if (!receipted) {
      await deps.publishStep(step("duplicate_reply"), async () => {
        await deps.surface.replyAt(
          {
            kind: "inlineReviewThread",
            prNumber: deps.surface.prNumber,
            inReplyToCommentId: rootCommentId,
          },
          duplicateReplyBody({ ...entry, resolve }, plan),
        );
      });
    }
    if (!resolve) return receipted ? "skipped" : "linked";
    const current = await deps.surface.getReviewThread(threadId);
    if (current?.isResolved === true) return receipted ? "skipped" : "resolved";
    if (current == null || !resolvable(current, botLogin)) return receipted ? "skipped" : "linked";
    await deps.publishStep(step("duplicate_resolve"), () =>
      deps.surface.resolveInlineReviewThread(threadId),
    );
    return "resolved";
  });
}

export async function executeDuplicateCleanup(
  plan: DuplicateCleanupPlan,
  deps: DuplicateCleanupDeps,
): Promise<DuplicateCleanupOutcome[]> {
  const outcomes: DuplicateCleanupOutcome[] = [];
  for (const entry of plan.duplicates) {
    outcomes.push({
      duplicateId: entry.finding.id,
      canonicalId: plan.canonical.id,
      canonicalUrl: plan.canonical.url,
      outcome: await cleanEntry(plan, entry, deps),
    });
  }
  return outcomes;
}
