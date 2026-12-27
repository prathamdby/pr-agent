import * as v from "valibot";
import { isSensitivePath } from "../../agent/ask/askSafety.ts";
import type { AgentSessionPhase } from "../../agent/runtime/types.ts";
import { AppError } from "../../errors/appError.ts";
import { severityDefinitionText } from "../../prompts/shared.ts";
import { NO_CANDIDATE_TEST_GAP } from "../../prompts/specialistPrompts.ts";
import { assertWorkspacePath } from "../../prWorkspace/repositoryReader.ts";
import {
  isAllowlistedPolicyPath,
  MAX_SPECIALIST_FINDINGS,
  REVIEW_RISK_PATH_PATTERNS,
  REVIEW_SEVERITY_RANK,
  type ReviewCancelAttribution,
} from "../../settings/index.ts";
import { normalizeEvidencePath, type EvidenceLedger } from "../evidenceLedger.ts";
import type { FindingId } from "../findingMarker.ts";
import type { InlinePlacement } from "../placement.ts";
import { reviewFindingEntries, type CoverageGapCeiling } from "../reviewSchema.ts";

export { NO_CANDIDATE_TEST_GAP };

export const SPECIALIST_IDS = ["correctness", "security", "quality", "tests"] as const;
export type SpecialistId = (typeof SPECIALIST_IDS)[number];
export const SKIPPABLE_SPECIALIST_IDS = ["security", "quality", "tests"] as const;
export type SkippableSpecialistId = (typeof SKIPPABLE_SPECIALIST_IDS)[number];
export type FindingSource = SpecialistId | "review";

export const TESTS_CLAIMS = ["coverage_gap", "invalidated_test"] as const;
export const CRITICAL_PATHS = ["money", "data_integrity", "correctness"] as const;
export type TestsClaim = (typeof TESTS_CLAIMS)[number];
export type CriticalPath = (typeof CRITICAL_PATHS)[number];

export type TestEvidence = {
  readonly searched: readonly string[];
  readonly read: readonly string[];
  readonly gap: string;
  readonly criticalPath?: CriticalPath;
};

export type TestsEvidenceFinding = {
  readonly suggestedSeverity: "P0" | "P1" | "P2" | "P3";
  readonly testsClaim?: TestsClaim;
  readonly testEvidence?: TestEvidence;
};

const {
  severity: _publishedSeverity,
  severityRationale: _severityRationale,
  ...specialistFindingEntries
} = reviewFindingEntries;

const specialistFindingSchema = v.pipe(
  v.object({
    ...specialistFindingEntries,
    suggestedSeverity: v.pipe(
      v.picklist(["P0", "P1", "P2", "P3"]),
      v.description(
        `Suggestion only. Judgment assigns the published severity. ${severityDefinitionText()}`,
      ),
    ),
    testsClaim: v.optional(
      v.pipe(
        v.picklist(TESTS_CLAIMS),
        v.description(
          "tests specialist only. coverage_gap names a missing test. invalidated_test names an existing test the change weakens.",
        ),
      ),
    ),
    testEvidence: v.optional(
      v.pipe(
        v.strictObject({
          searched: v.pipe(
            v.array(v.pipe(v.string(), v.minLength(1))),
            v.minLength(1),
            v.maxLength(8),
            v.description("Queries searched before the coverage claim. One to eight."),
          ),
          read: v.pipe(
            v.array(v.pipe(v.string(), v.minLength(1))),
            v.maxLength(16),
            v.description(
              "Workspace-relative paths read. Empty only when no candidate test exists.",
            ),
          ),
          gap: v.pipe(
            v.string(),
            v.minLength(1),
            v.description(
              "The missed neighbor. When read is empty, the shared no-candidate sentence.",
            ),
          ),
          criticalPath: v.optional(
            v.pipe(
              v.picklist(CRITICAL_PATHS),
              v.description(
                "Set when the untested neighbor is money, data integrity, or correctness.",
              ),
            ),
          ),
        }),
        v.description("Required for a tests coverage_gap finding. Omitted by other lenses."),
      ),
    ),
  }),
  v.forward(
    v.check((finding) => finding.startLine <= finding.endLine, "startLine must be <= endLine"),
    ["endLine"],
  ),
  v.forward(
    v.check(
      (finding) => finding.fixPrompt.trim().length > 0,
      "fixPrompt is required for P0/P1/P2/P3 findings",
    ),
    ["fixPrompt"],
  ),
);

export const specialistReportSchema = v.pipe(
  v.object({
    status: v.picklist(["findings", "no_findings"]),
    findings: v.optional(
      v.pipe(v.array(specialistFindingSchema), v.maxLength(MAX_SPECIALIST_FINDINGS)),
      [],
    ),
    notes: v.optional(v.pipe(v.string(), v.maxLength(4000))),
  }),
  v.check(
    (report) => !(report.status === "findings" && report.findings.length === 0),
    "status 'findings' requires at least one finding",
  ),
  v.check(
    (report) => !(report.status === "no_findings" && report.findings.length > 0),
    "status 'no_findings' must not carry findings",
  ),
);

export type SpecialistReport = v.InferOutput<typeof specialistReportSchema>;

export type AcceptedFindingSlimReference = {
  readonly findingId: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
};

export type SpecialistOutcome =
  | {
      readonly kind: "report";
      readonly specialist: SpecialistId;
      readonly report: SpecialistReport & { readonly status: "findings" };
      readonly durationMs: number;
    }
  | {
      readonly kind: "empty";
      readonly specialist: SpecialistId;
      readonly durationMs: number;
      readonly report?: SpecialistReport;
    }
  | {
      readonly kind: "error";
      readonly specialist: SpecialistId;
      readonly error: AppError;
      readonly durationMs: number;
    };

export type ReviewRunGateResult =
  | { readonly kind: "continue" }
  | { readonly kind: "stop"; readonly reason: "superseded" | "stale_head" }
  | {
      readonly kind: "stop";
      readonly reason: "cancelled";
      readonly attribution: ReviewCancelAttribution;
    }
  | { readonly kind: "finalize"; readonly reason: "deadline" };

export type ReviewRunTiming = {
  readonly returnByMs: number;
  readonly modelStopAtMs: number;
  readonly remainingModelMs: (now?: number) => number;
  readonly remainingTotalMs: (now?: number) => number;
};

export type ReviewRunGate = {
  readonly check: () => Promise<ReviewRunGateResult>;
  readonly checkCancellation?: () => Promise<ReviewRunGateResult>;
};

export type SpecialistRunPhase =
  | { readonly phase: "waiting" }
  | { readonly phase: "running" }
  | { readonly phase: "done"; readonly findingsAccepted: number }
  | { readonly phase: "no_findings" }
  | { readonly phase: "failed" }
  | { readonly phase: "unjudged" }
  | { readonly phase: "skipped" };

export type ReconRunPhase = "running" | "done";

export type OrchestratedRunLifecycle =
  | { readonly kind: "running" }
  | { readonly kind: "stopped"; readonly reason: "superseded" | "stale_head" | "host_abort" }
  | {
      readonly kind: "stopped";
      readonly reason: "cancelled";
      readonly attribution: ReviewCancelAttribution;
    }
  | { readonly kind: "finalizing"; readonly reason: "deadline" }
  | { readonly kind: "complete" };

export type OrchestratedRunState = {
  recon: ReconRunPhase;
  readonly specialists: Record<SpecialistId, SpecialistRunPhase>;
  readonly outcomes: Partial<Record<SpecialistId, SpecialistOutcome>>;
  readonly completionOrder: SpecialistId[];
  readonly failedSpecialists: SpecialistId[];
  readonly skippedSpecialists: SpecialistId[];
  briefFallback: boolean;
  judgment: "model" | "degraded";
  lifecycle: OrchestratedRunLifecycle;
  progressRevision: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  summary:
    | { readonly kind: "pending" }
    | { readonly kind: "published" }
    | { readonly kind: "failed" };
};

export function isFindingSource(value: unknown): value is FindingSource {
  return value === "review" || SPECIALIST_IDS.some((specialist) => specialist === value);
}

export type SummaryOnlyReason =
  | "cap"
  | "budget"
  | "anchor"
  | "inventory_incomplete"
  | "unanswered_overlap";

export type AcceptedPlacement =
  | {
      readonly kind: "posted" | "resumed";
      readonly source: FindingSource;
      readonly placement: InlinePlacement;
      readonly findingId: FindingId;
      readonly reviewId: number;
      readonly reopens?: FindingId;
    }
  | {
      readonly kind: "summary_only";
      readonly source: FindingSource;
      readonly placement: InlinePlacement;
      readonly findingId: FindingId;
      readonly reason: SummaryOnlyReason;
      readonly reopens?: FindingId;
    };

export type ReaffirmedFinding = {
  readonly id: FindingId;
  readonly source: FindingSource;
  readonly severity: InlinePlacement["finding"]["severity"];
  readonly judged?: boolean;
  readonly coverageGapCeiling?: CoverageGapCeiling;
  readonly heldBy: "thread" | "summary" | "run";
  readonly placement: InlinePlacement;
};

export type FindingLedger = {
  readonly accepted: readonly AcceptedPlacement[];
  readonly reaffirmed: readonly ReaffirmedFinding[];
  readonly suppressedDismissedCount: number;
  readonly inlineReviewIds: readonly number[];
  readonly postedInlineCount: number;
  readonly threadCallCount: number;
  readonly threadBudgetExhausted: boolean;
};

export type FindingLedgerDelta = FindingLedger;

export type ReviewCoverage =
  | { readonly kind: "full"; readonly skipped?: readonly SpecialistId[] }
  | {
      readonly kind: "partial";
      readonly failed?: readonly SpecialistId[];
      readonly paths?: readonly string[];
      readonly unjudged?: readonly SpecialistId[];
      readonly skipped?: readonly SpecialistId[];
      readonly note: string;
    }
  | { readonly kind: "none"; readonly failed: readonly SpecialistId[] };

const SECURITY_SKIP_SAFE_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|webp|ico|woff2?)$/i;
const SECURITY_BLOCKING_RISK_CATEGORIES = ["auth", "migration", "config", "security"] as const;

export type SkipSpecialistChangeSet = {
  readonly paths: readonly string[];
  readonly truncated: boolean;
};

export function canSkipSecurityForChangedPaths(
  changeSet?: SkipSpecialistChangeSet | null,
): boolean {
  if (changeSet == null || changeSet.truncated || changeSet.paths.length === 0) return false;
  for (const rawPath of changeSet.paths) {
    const normalized = rawPath.replace(/^\.\//, "");
    if (
      normalized.length === 0 ||
      isSensitivePath(normalized) ||
      isAllowlistedPolicyPath(normalized) ||
      SECURITY_BLOCKING_RISK_CATEGORIES.some((category) =>
        REVIEW_RISK_PATH_PATTERNS[category].some((pattern) => pattern.test(normalized)),
      ) ||
      !SECURITY_SKIP_SAFE_EXT_RE.test(normalized)
    ) {
      return false;
    }
  }
  return true;
}

export function resolveSkippedSpecialists(
  brief:
    | {
        readonly skipSpecialists?: readonly {
          readonly specialist: SkippableSpecialistId;
          readonly reason: string;
        }[];
      }
    | null
    | undefined,
  keep?: { readonly changeSet?: SkipSpecialistChangeSet | null },
): SpecialistId[] {
  const requested = new Set<SpecialistId>(
    brief?.skipSpecialists?.map((entry) => entry.specialist) ?? [],
  );
  const securitySkipAllowed =
    requested.has("security") && canSkipSecurityForChangedPaths(keep?.changeSet);
  return SPECIALIST_IDS.filter(
    (specialist) =>
      specialist !== "correctness" &&
      requested.has(specialist) &&
      (specialist !== "security" || securitySkipAllowed),
  );
}

export function decidingCoverageReason(
  coverage: Extract<ReviewCoverage, { readonly kind: "partial" }>,
): "unjudged" | "specialists" | "unread" {
  if ((coverage.unjudged?.length ?? 0) > 0) return "unjudged";
  if ((coverage.failed?.length ?? 0) > 0 || coverage.skipped?.includes("security") === true) {
    return "specialists";
  }
  return "unread";
}

export function createFindingLedger(initial?: Partial<FindingLedger>): FindingLedger {
  return {
    accepted: [...(initial?.accepted ?? [])],
    reaffirmed: [...(initial?.reaffirmed ?? [])],
    suppressedDismissedCount: initial?.suppressedDismissedCount ?? 0,
    inlineReviewIds: [...new Set(initial?.inlineReviewIds ?? [])],
    postedInlineCount: initial?.postedInlineCount ?? 0,
    threadCallCount: initial?.threadCallCount ?? 0,
    threadBudgetExhausted: initial?.threadBudgetExhausted ?? false,
  };
}

export function applyFindingLedgerDelta(
  ledger: FindingLedger,
  delta: FindingLedgerDelta,
): FindingLedger {
  return {
    accepted: [...ledger.accepted, ...delta.accepted],
    reaffirmed: [...ledger.reaffirmed, ...delta.reaffirmed],
    suppressedDismissedCount: ledger.suppressedDismissedCount + delta.suppressedDismissedCount,
    inlineReviewIds: [...new Set([...ledger.inlineReviewIds, ...delta.inlineReviewIds])],
    postedInlineCount: ledger.postedInlineCount + delta.postedInlineCount,
    threadCallCount: ledger.threadCallCount + delta.threadCallCount,
    threadBudgetExhausted: ledger.threadBudgetExhausted || delta.threadBudgetExhausted,
  };
}

export function carriedReaffirmedFindings(ledger: FindingLedger): ReaffirmedFinding[] {
  const seen = new Set<FindingId>(ledger.accepted.map((accepted) => accepted.findingId));
  return ledger.reaffirmed.filter((entry) => {
    if (entry.heldBy === "run" || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

export function ledgerFindings(ledger: FindingLedger): InlinePlacement["finding"][] {
  return [
    ...ledger.accepted.map((accepted) => accepted.placement.finding),
    ...carriedReaffirmedFindings(ledger).map((entry) => entry.placement.finding),
  ];
}

export function countAcceptedForSource(ledger: FindingLedger, source: FindingSource): number {
  return (
    ledger.accepted.filter((placement) => placement.source === source).length +
    ledger.reaffirmed.filter((entry) => entry.source === source).length
  );
}

export function specialistDonePhase(
  ledgerBefore: FindingLedger,
  ledgerAfter: FindingLedger,
  source: SpecialistId,
): Extract<SpecialistRunPhase, { phase: "done" }> {
  return {
    phase: "done",
    findingsAccepted:
      countAcceptedForSource(ledgerAfter, source) - countAcceptedForSource(ledgerBefore, source),
  };
}

export const ORCHESTRATOR_PHASE_TOOLS = [
  "submit_specialist_brief",
  "publish_thread",
  "declare_duplicate",
  "publish_summary",
] as const;

export type OrchestratorPhaseTool = (typeof ORCHESTRATOR_PHASE_TOOLS)[number];
export const WRONG_PHASE_TOOL_CODE = "review.tool_wrong_phase" as const;

const ALLOWED_BY_PHASE: Readonly<
  Partial<Record<AgentSessionPhase, ReadonlySet<OrchestratorPhaseTool>>>
> = {
  recon: new Set(["submit_specialist_brief"]),
  judgment: new Set(["publish_thread", "declare_duplicate"]),
  synthesis: new Set(["publish_summary"]),
  validation_repair: new Set(["publish_summary"]),
  publish_recovery: new Set(["publish_summary"]),
};

export type PhaseToolGateResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: typeof WRONG_PHASE_TOOL_CODE;
      readonly toolName: OrchestratorPhaseTool;
      readonly phase: AgentSessionPhase;
      readonly allowed: readonly OrchestratorPhaseTool[];
      readonly error: string;
    };

export type OrchestratorPhaseRef = { current: AgentSessionPhase };

export function createOrchestratorPhaseRef(
  initial: AgentSessionPhase = "recon",
): OrchestratorPhaseRef {
  return { current: initial };
}

export function assertPhaseToolAllowed(
  phase: AgentSessionPhase,
  toolName: OrchestratorPhaseTool,
): PhaseToolGateResult {
  const allowed = ALLOWED_BY_PHASE[phase];
  if (allowed?.has(toolName)) return { ok: true };
  const allowedList = allowed ? [...allowed] : [];
  return {
    ok: false,
    code: WRONG_PHASE_TOOL_CODE,
    toolName,
    phase,
    allowed: allowedList,
    error: `Tool ${toolName} is not allowed during phase ${phase}. Allowed: ${
      allowedList.length > 0 ? allowedList.join(", ") : "(none)"
    }.`,
  };
}

function wrongPhaseBody(
  toolName: string,
  gate: {
    readonly code: typeof WRONG_PHASE_TOOL_CODE;
    readonly phase: AgentSessionPhase;
    readonly allowed: readonly OrchestratorPhaseTool[];
    readonly error: string;
  },
) {
  if (toolName === "submit_specialist_brief") {
    return { accepted: false as const, ...gate };
  }
  if (toolName === "publish_thread" || toolName === "declare_duplicate") {
    return { kind: "wrong_phase" as const, ...gate };
  }
  return { ok: false as const, ...gate };
}

export function wrongPhaseExecutor(phaseRef: OrchestratorPhaseRef, toolName: string) {
  return async (_args: Record<string, unknown>) => {
    const phaseTool = ORCHESTRATOR_PHASE_TOOLS.find((name) => name === toolName);
    const gate =
      phaseTool == null
        ? {
            ok: false as const,
            code: WRONG_PHASE_TOOL_CODE,
            phase: phaseRef.current,
            allowed: [] as readonly OrchestratorPhaseTool[],
            error: `Tool ${toolName} is not allowed during phase ${phaseRef.current}. Allowed: (none).`,
          }
        : assertPhaseToolAllowed(phaseRef.current, phaseTool);
    if (!gate.ok) {
      return wrongPhaseBody(toolName, {
        code: gate.code,
        phase: gate.phase,
        allowed: gate.allowed,
        error: gate.error,
      });
    }
    return wrongPhaseBody(toolName, {
      code: WRONG_PHASE_TOOL_CODE,
      phase: phaseRef.current,
      allowed: [],
      error: `Tool ${toolName} is not executed on this session.`,
    });
  };
}

export function coverageGapCeiling(
  finding: Pick<TestsEvidenceFinding, "testsClaim" | "testEvidence">,
): "P0" | "P1" | undefined {
  if (finding.testsClaim !== "coverage_gap" || finding.testEvidence == null) return undefined;
  return finding.testEvidence.criticalPath == null ? "P1" : "P0";
}

export type CoverageGapReportAnchor = {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
};

export function coverageGapCeilingForFinding(params: {
  readonly specialist: SpecialistId;
  readonly reportFindings: readonly (TestsEvidenceFinding & {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly title: string;
  })[];
  readonly finding: {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly title: string;
  };
  readonly reportAnchors?: readonly CoverageGapReportAnchor[];
}): "P0" | "P1" | undefined {
  if (params.specialist !== "tests") return undefined;
  const anchors = params.reportAnchors ?? [params.finding];
  const gaps = params.reportFindings.filter(
    (row) =>
      row.testsClaim === "coverage_gap" &&
      anchors.some(
        (anchor) =>
          row.file === anchor.file &&
          row.startLine === anchor.startLine &&
          row.endLine === anchor.endLine &&
          row.title === anchor.title,
      ),
  );
  if (gaps.length === 0) return undefined;
  return gaps.every((gap) => coverageGapCeiling(gap) === "P0") ? "P0" : "P1";
}

export function coverageGapPublishError(params: {
  readonly specialist: SpecialistId;
  readonly reportFindings: readonly (TestsEvidenceFinding & {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly title: string;
  })[];
  readonly finding: {
    readonly severity: "P0" | "P1" | "P2" | "P3";
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly title: string;
  };
  readonly reportAnchors?: readonly CoverageGapReportAnchor[];
}): string | undefined {
  const ceiling = coverageGapCeilingForFinding(params);
  if (ceiling == null) return undefined;
  if (REVIEW_SEVERITY_RANK[params.finding.severity] < REVIEW_SEVERITY_RANK[ceiling]) {
    return `coverage gap severity ${params.finding.severity} is above the ${ceiling} ceiling`;
  }
  return undefined;
}

export function testsFindingError(params: {
  readonly specialist: SpecialistId;
  readonly findings: readonly TestsEvidenceFinding[];
  readonly cwd: string;
  readonly ledger: EvidenceLedger | undefined;
  readonly requireContentRead: boolean;
}): string | undefined {
  if (params.specialist !== "tests") return undefined;
  for (const finding of params.findings) {
    if (finding.testsClaim == null) return "A tests finding requires testsClaim.";
    if (finding.testsClaim !== "coverage_gap") continue;
    const evidence = finding.testEvidence;
    if (evidence == null) return "A coverage_gap finding requires testEvidence.";
    if (evidence.read.length === 0 && evidence.gap !== NO_CANDIDATE_TEST_GAP) {
      return `When read is empty, gap must be ${NO_CANDIDATE_TEST_GAP}`;
    }
    if (evidence.read.length > 0 && evidence.gap === NO_CANDIDATE_TEST_GAP) {
      return "When read lists paths, gap names the missed neighbor.";
    }
    if (finding.suggestedSeverity === "P0" && evidence.criticalPath == null) {
      return "A coverage gap without criticalPath has ceiling P1.";
    }
    for (const path of evidence.read) {
      try {
        assertWorkspacePath(params.cwd, path);
      } catch (error) {
        if (error instanceof AppError && error.kind === "path_traversal") {
          return `read path is outside the workspace: ${path}`;
        }
        throw error;
      }
      if (isSensitivePath(path)) return `read path is sensitive: ${path}`;
      if (!params.requireContentRead) continue;
      const normalized = normalizeEvidencePath(path);
      if (
        params.ledger != null &&
        params.ledger.snapshot().some((read) => read.path === normalized)
      ) {
        continue;
      }
      return `read path has no content read in this run: ${path}`;
    }
  }
  return undefined;
}

export type DeadlineResult<T> =
  | { readonly kind: "settled"; readonly value: T }
  | { readonly kind: "rejected"; readonly error: unknown }
  | { readonly kind: "deadline" }
  | { readonly kind: "aborted" };

export async function settleBefore<T>(
  promise: Promise<T>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<DeadlineResult<T>> {
  if (signal?.aborted) return { kind: "aborted" };
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return { kind: "deadline" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<DeadlineResult<T>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: "deadline" });
    }, remainingMs);
  });
  const settled: Promise<DeadlineResult<T>> = promise.then(
    (value) => ({ kind: "settled", value }),
    (error: unknown) => ({ kind: "rejected", error }),
  );
  let removeAbort: (() => void) | undefined;
  const aborted =
    signal == null
      ? undefined
      : new Promise<DeadlineResult<T>>((resolve) => {
          const onAbort = () => {
            resolve({ kind: "aborted" });
          };
          signal.addEventListener("abort", onAbort, { once: true });
          removeAbort = () => {
            signal.removeEventListener("abort", onAbort);
          };
        });
  const result = await Promise.race(
    aborted == null ? [settled, deadline] : [settled, deadline, aborted],
  );
  if (timer) clearTimeout(timer);
  removeAbort?.();
  return result;
}

export type ReviewStep =
  | { readonly kind: "recon" }
  | { readonly kind: "repair_brief" }
  | { readonly kind: "stop_on_host_abort" }
  | { readonly kind: "dispatch_specialists" }
  | { readonly kind: "terminal_tick" }
  | { readonly kind: "finalize_deadline" }
  | { readonly kind: "failure_notice" }
  | { readonly kind: "synthesis" }
  | { readonly kind: "repair_summary" }
  | { readonly kind: "recover_summary" }
  | { readonly kind: "settle_summary" }
  | { readonly kind: "deterministic_summary" }
  | { readonly kind: "done" };

export type ReviewStepKind = ReviewStep["kind"];

export type ReviewStepFacts = {
  readonly hasSession: boolean;
  readonly sessionRetired: boolean;
  readonly briefSubmitted: boolean;
  readonly hostAborted: boolean;
  readonly lifecycle: "running" | "stopped" | "finalizing" | "complete";
  readonly failedSpecialists: number;
  readonly specialistCount: number;
  readonly summaryPublished: boolean;
  readonly recoveryRoundsRun: number;
  readonly recoveryRoundLimit: number;
};

function afterAbortCheck(facts: ReviewStepFacts): ReviewStep {
  return facts.lifecycle !== "stopped" ? { kind: "dispatch_specialists" } : finishStep(facts);
}

function finishStep(facts: ReviewStepFacts): ReviewStep {
  if (facts.lifecycle === "stopped") return { kind: "terminal_tick" };
  if (facts.lifecycle === "finalizing") return { kind: "finalize_deadline" };
  if (facts.failedSpecialists === facts.specialistCount) return { kind: "failure_notice" };
  if (!facts.sessionRetired && facts.hasSession) return { kind: "synthesis" };
  return { kind: "deterministic_summary" };
}

function summaryLoopOpen(facts: ReviewStepFacts): boolean {
  return !facts.summaryPublished && !facts.sessionRetired && facts.lifecycle === "running";
}

function recoverOrSettle(facts: ReviewStepFacts): ReviewStep {
  return summaryLoopOpen(facts) && facts.recoveryRoundsRun < facts.recoveryRoundLimit
    ? { kind: "recover_summary" }
    : { kind: "settle_summary" };
}

function briefOrAfter(facts: ReviewStepFacts): ReviewStep {
  return !facts.briefSubmitted && !facts.sessionRetired && facts.hasSession
    ? { kind: "repair_brief" }
    : afterAbortCheck(facts);
}

export function nextStep(last: ReviewStepKind | null, facts: ReviewStepFacts): ReviewStep {
  if (facts.hostAborted && facts.lifecycle === "running" && last !== "stop_on_host_abort") {
    return { kind: "stop_on_host_abort" };
  }
  switch (last) {
    case null:
      return facts.hasSession ? { kind: "recon" } : briefOrAfter(facts);
    case "recon":
      return briefOrAfter(facts);
    case "repair_brief":
    case "stop_on_host_abort":
      return afterAbortCheck(facts);
    case "dispatch_specialists":
      return finishStep(facts);
    case "synthesis":
      if (facts.lifecycle !== "running") return finishStep(facts);
      return summaryLoopOpen(facts) ? { kind: "repair_summary" } : recoverOrSettle(facts);
    case "repair_summary":
    case "recover_summary":
      if (facts.lifecycle !== "running") return finishStep(facts);
      return recoverOrSettle(facts);
    case "terminal_tick":
    case "finalize_deadline":
    case "failure_notice":
    case "settle_summary":
    case "deterministic_summary":
    case "done":
      return { kind: "done" };
    default: {
      const exhaustive: never = last;
      return exhaustive;
    }
  }
}
