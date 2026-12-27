import path from "node:path";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import * as v from "valibot";
import { isSensitivePath } from "../../agent/ask/askSafety.ts";
import type { AgentRunnerToolExecutor } from "../../agent/providers.ts";
import { safeEmitDecisionEvent } from "../../agent/runtime/agentEvents.ts";
import type { PiSession } from "../../agent/runtime/types.ts";
import { parseToolInput, toToolParameters } from "../../agent/tools/toolHelpers.ts";
import type { GovernedReadWindow } from "../../agent/tools/workspaceToolset.ts";
import { AppError, toAppError } from "../../errors/appError.ts";
import type { PinnedRepositoryReader } from "../../prWorkspace/repositoryReader.ts";
import { parseCommentableRightLineRanges } from "../../prWorkspace/reviewDiffIndex.ts";
import {
  BRIEF_SLICE_ANCHOR_PADDING_LINES,
  BRIEF_SLICE_MAX_LINES,
  BRIEF_SLICE_MAX_TOTAL_BYTES,
  JUDGMENT_EXCERPT_CONTEXT_LINES,
  JUDGMENT_EXCERPT_MAX_LINES,
  JUDGMENT_EXCERPT_MAX_TOTAL_BYTES,
  REVIEW_DISPOSITION_NOTE_MAX_CHARS,
  REVIEW_FINDING_SEVERITY_RATIONALE_MAX_CHARS,
  REVIEW_RISK_PATH_PATTERNS,
  REVIEW_SEVERITY_RANK,
  SLICE_IO_CONCURRENCY,
  SURROUNDING_CONTEXT_MAX_FILES,
  SURROUNDING_CONTEXT_MAX_LINES_PER_FILE,
  SURROUNDING_CONTEXT_MAX_TOTAL_BYTES,
} from "../../settings/index.ts";
import type { AsyncMutex } from "../../util/asyncMutex.ts";
import {
  normalizeEvidencePath,
  recordDeliveredFileRead,
  type DeliveredFileRead,
  type EvidenceLedger,
  type EvidenceRead,
} from "../evidenceLedger.ts";
import {
  isDocsOnlyPath,
  isGeneratedOrLockfilePath,
  mapBounded,
  type ChangedFileSeed,
} from "../run/reviewRunSetup.ts";
import {
  MAX_OVERLAP_ROUNDS,
  reconcileObservation,
  retrievalCandidateIds,
  type AcceptedThisRun,
  type DuplicateCleanupRefusal,
  type FindingCheck,
  type ObservationRelation,
  type OverlapCandidate,
  type ReconcileOutcome,
} from "../findingLifecycle.ts";
import {
  capFindingDetail,
  derivedFindingId,
  isFindingId,
  mintFindingId,
  neutralizeMarkerEcho,
  type FindingId,
  type FindingInventory,
  type InventoryCompleteness,
  type InventoryFinding,
} from "../findingMarker.ts";
import {
  compareReviewFindingsBySeverityFileLine,
  redactReviewPayloadSecrets,
  redactReviewText,
  validateReviewPayload,
} from "../findingPipeline.ts";
import { reviewFindingPlacementKey } from "../placement.ts";
import {
  publishReviewSummaryOnly,
  type PublishSummaryOnlyResult,
} from "../publish/publishSummaryOnly.ts";
import { redactWorkOutputArtifactPayload } from "../../agentWork/workOutputArtifactRepository.ts";
import { redactOutboundSecrets } from "../../security/redact.ts";
import {
  findingIdScope,
  planFindingBatch,
  publishFindingBatch,
  reconciledFindingKey,
  resolveBoundPolicyFootersWithStatus,
  type DeclaredDuplicate,
  type FindingBatchInput,
  type FindingBatchResult,
  type PublishStopReason,
  type ReviewPublishSession,
} from "../publish/reviewPublish.ts";
import type {
  PlannedInlineBatch,
  ReviewPublicationPlanCore,
} from "../publish/reviewPublicationPlan.ts";
import {
  cappedFindingSeverity,
  createReviewPayloadSchema,
  formatReviewValidationError,
  REVIEW_PUBLISH_SUMMARY_FIELDS,
  reviewFindingEntries,
  reviewFindingSchema,
  reviewPayloadFromFindings,
  type ReviewFinding,
  type ReviewPayload,
} from "../reviewSchema.ts";
import {
  applyFindingLedgerDelta,
  assertPhaseToolAllowed,
  coverageGapCeilingForFinding,
  coverageGapPublishError,
  createFindingLedger,
  ledgerFindings,
  settleBefore,
  SKIPPABLE_SPECIALIST_IDS,
  SPECIALIST_IDS,
  specialistReportSchema,
  type AcceptedFindingSlimReference,
  type AcceptedPlacement,
  type CoverageGapReportAnchor,
  type FindingLedger,
  type FindingSource,
  type OrchestratorPhaseRef,
  type ReviewCoverage,
  type SpecialistId,
  type SpecialistReport,
} from "./orchestratorTypes.ts";

const cappedBriefText = (maxChars: number, description: string) =>
  v.pipe(
    v.string(),
    v.maxLength(maxChars),
    v.description(`${description} At most ${maxChars} characters.`),
  );

export const briefCodeAnchorSchema = v.pipe(
  v.object({
    path: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
    startLine: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    endLine: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    symbol: v.optional(v.pipe(v.string(), v.maxLength(160))),
  }),
  v.check((anchor) => anchor.endLine >= anchor.startLine, "endLine must be >= startLine."),
);

export const briefContextSliceSchema = v.pipe(
  v.object({
    path: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
    startLine: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    endLine: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    symbol: v.optional(v.pipe(v.string(), v.maxLength(160))),
    why: v.pipe(
      cappedBriefText(300, "What this slice lets the specialist verify."),
      v.minLength(1),
    ),
    lenses: v.optional(
      v.pipe(
        v.array(v.picklist(SPECIALIST_IDS)),
        v.minLength(1),
        v.maxLength(SPECIALIST_IDS.length),
      ),
    ),
  }),
  v.check((slice) => slice.endLine >= slice.startLine, "endLine must be >= startLine."),
);

export type BriefCodeAnchor = v.InferOutput<typeof briefCodeAnchorSchema>;
export type BriefContextSlice = v.InferOutput<typeof briefContextSliceSchema>;

export const specialistBriefSchema = v.object({
  prIntent: v.pipe(cappedBriefText(2000, "What the pull request sets out to do."), v.minLength(1)),
  architectureNotes: cappedBriefText(6000, "Cross-cutting invariants."),
  riskAreas: v.pipe(
    v.array(
      v.object({
        area: cappedBriefText(200, "Short name for the risk."),
        files: v.pipe(v.array(v.string()), v.maxLength(20)),
        reason: cappedBriefText(
          1000,
          "The concrete hypothesis and what the owning specialist verifies.",
        ),
        lenses: v.optional(
          v.pipe(
            v.array(v.picklist(SPECIALIST_IDS)),
            v.minLength(1),
            v.maxLength(SPECIALIST_IDS.length),
          ),
        ),
        anchors: v.optional(v.pipe(v.array(briefCodeAnchorSchema), v.maxLength(8))),
      }),
    ),
    v.maxLength(12),
  ),
  fileMap: cappedBriefText(6000, "Navigation notes for the changed files."),
  specialistFocus: v.object({
    correctness: cappedBriefText(1500, "Charter for the correctness lens."),
    security: cappedBriefText(1500, "Charter for the security lens."),
    quality: cappedBriefText(1500, "Charter for the quality lens."),
    tests: cappedBriefText(1500, "Charter for the tests lens."),
  }),
  contextSlices: v.optional(v.pipe(v.array(briefContextSliceSchema), v.maxLength(24))),
  skipSpecialists: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          specialist: v.picklist(SKIPPABLE_SPECIALIST_IDS),
          reason: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(300)),
        }),
      ),
      v.maxLength(3),
      v.check(
        (entries) => new Set(entries.map((entry) => entry.specialist)).size === entries.length,
        "Each skipSpecialists entry names a different specialist.",
      ),
    ),
  ),
});

export type SpecialistBrief = v.InferOutput<typeof specialistBriefSchema>;

export type SpecialistBriefRenderOptions = {
  readonly pullRequestMetadata?: {
    readonly title: string;
    readonly body: string | null;
  };
};

export function buildSpecialistBriefTool(
  phaseRef: OrchestratorPhaseRef,
  options?: {
    readonly initialBrief?: SpecialistBrief;
    readonly onAccepted?: (brief: SpecialistBrief) => Promise<void>;
  },
) {
  let brief: SpecialistBrief | null = options?.initialBrief ?? null;
  let validationError: string | null = null;
  const piTool: PiTool = {
    name: "submit_specialist_brief",
    description:
      "Submit the reconnaissance brief that every specialist receives. Call it once your investigation is done. Risk areas and focus notes are hypotheses for the specialists to verify, so name concrete paths, line anchors, symbols, and owning lenses rather than conclusions. Use contextSlices to point at surrounding non-diff files (callers, interfaces, middleware, sibling copies, existing tests) by path and line range; the server opens those slices and any unseeded risk anchors verbatim into the targeted specialists' prompts and read ledgers. A rejected call returns the validation error; fix the named fields and call again. Optional skipSpecialists names a security, quality, or tests lens the change gives nothing to check, each with a reason; correctness always runs.",
    parameters: toToolParameters(specialistBriefSchema),
  };
  const executor: AgentRunnerToolExecutor = async (args) => {
    const gate = assertPhaseToolAllowed(phaseRef.current, "submit_specialist_brief");
    if (!gate.ok) {
      validationError = gate.error;
      return {
        accepted: false,
        code: gate.code,
        phase: gate.phase,
        allowed: gate.allowed,
        error: gate.error,
      };
    }
    const parsed = parseToolInput(specialistBriefSchema, args, {
      toolName: "submit_specialist_brief",
      errorTitle: "SpecialistBrief validation failed:",
    });
    if (!parsed.ok) {
      validationError = parsed.error;
      return { accepted: false, error: validationError };
    }
    await options?.onAccepted?.(parsed.value);
    brief = parsed.value;
    validationError = null;
    return { accepted: true };
  };
  return {
    piTool,
    executor,
    getBrief: () => brief,
    getValidationError: () => validationError,
    clearValidationError: () => {
      validationError = null;
    },
  };
}

export const SUBMIT_FINDINGS_REPORT_NAME = "submit_findings_report";
export const SUBMIT_FINDINGS_REPORT_DESCRIPTION =
  "Submit your final findings report. This ends your investigation. Use status `findings` with at least one finding, or `no_findings` with an empty findings array. Keep each finding's file and line range within lines a file read or diff result returned in this session. The server drops findings without that evidence. The first time this happens, the result lists the dropped findings with accepted:false so you can read the lines and resubmit.";
export const SUBMIT_FINDINGS_REPORT_PARAMETERS = toToolParameters(specialistReportSchema);

export type SpecialistWorkspaceTools = {
  readonly piTools: readonly PiTool[];
  readonly executors: Record<string, AgentRunnerToolExecutor>;
};

export function buildSubmitFindingsReportPiTool(): PiTool {
  return {
    name: SUBMIT_FINDINGS_REPORT_NAME,
    description: SUBMIT_FINDINGS_REPORT_DESCRIPTION,
    parameters: SUBMIT_FINDINGS_REPORT_PARAMETERS,
  };
}

export function buildSpecialistSessionTools(
  workspaceTools: SpecialistWorkspaceTools,
  submit: { readonly piTool: PiTool; readonly executor: AgentRunnerToolExecutor },
) {
  if (submit.piTool.name !== SUBMIT_FINDINGS_REPORT_NAME) {
    throw new AppError({
      domain: "review",
      kind: "submit_tool_mismatch",
      message: `expected ${SUBMIT_FINDINGS_REPORT_NAME}, got ${submit.piTool.name}`,
      context: { expected: SUBMIT_FINDINGS_REPORT_NAME, got: submit.piTool.name },
    });
  }
  return {
    piTools: [...workspaceTools.piTools, submit.piTool],
    executors: {
      ...workspaceTools.executors,
      [SUBMIT_FINDINGS_REPORT_NAME]: submit.executor,
    },
  };
}

export const REJECTED_DISPOSITION_REASONS = [
  "unconfirmed_trigger",
  "already_covered",
  "guarded",
  "unreachable",
  "out_of_contract",
  "wrong_anchor",
  "library_misread",
] as const;

export type RejectedDispositionReason = (typeof REJECTED_DISPOSITION_REASONS)[number];

export type JudgmentDisposition = {
  readonly candidateId: string;
  readonly verdict: "accepted" | "rejected";
  readonly reason: "confirmed" | RejectedDispositionReason;
  readonly note?: string;
};

export type AwaitingCandidate = {
  readonly candidateId: FindingId;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
};

export type StoredDisposition = {
  readonly id: string;
  readonly verdict: "accepted" | "rejected";
  readonly reason: JudgmentDisposition["reason"];
  readonly note?: string;
};

type Identity = {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
};

type SubmittedFinding = {
  readonly finding: ReviewFinding;
  readonly relation: ObservationRelation | string;
  readonly sourceCandidateId?: string;
};

type HydratedDisposition = JudgmentDisposition & {
  readonly severity?: ReviewFinding["severity"];
  readonly severityRationale?: string;
  readonly relation?: ObservationRelation | string;
};

function sameIdentity(left: Identity, right: Identity): boolean {
  return (
    left.file === right.file &&
    left.startLine === right.startLine &&
    left.endLine === right.endLine &&
    left.title === right.title
  );
}

export function candidateFindingId(params: { readonly specialist: string } & Identity): FindingId {
  return derivedFindingId([
    params.specialist,
    params.file,
    String(params.startLine),
    String(params.endLine),
    params.title,
  ]);
}

function submittedCandidateId(specialist: SpecialistId, entry: SubmittedFinding): string {
  return entry.sourceCandidateId ?? candidateFindingId({ specialist, ...entry.finding });
}

function submittedReportAnchors(
  specialist: SpecialistId,
  report: SpecialistReport | null,
  entry: SubmittedFinding,
): readonly CoverageGapReportAnchor[] | undefined {
  if (entry.sourceCandidateId == null || report == null) return undefined;
  return report.findings
    .filter((row) => candidateFindingId({ specialist, ...row }) === entry.sourceCandidateId)
    .map((row) => ({
      file: row.file,
      startLine: row.startLine,
      endLine: row.endLine,
      title: row.title,
    }));
}

export function awaitingCandidates(
  specialist: SpecialistId,
  report: SpecialistReport | null,
  ledger: FindingLedger,
): readonly AwaitingCandidate[] {
  if (report == null) return [];
  const seen = new Set<string>();
  const awaiting: AwaitingCandidate[] = [];
  for (const finding of report.findings) {
    if (
      ledger.accepted.some(
        (entry) => entry.source === specialist && sameIdentity(entry.placement.finding, finding),
      )
    ) {
      continue;
    }
    const candidateId = candidateFindingId({ specialist, ...finding });
    if (seen.has(candidateId)) continue;
    seen.add(candidateId);
    awaiting.push({
      candidateId,
      file: finding.file,
      startLine: finding.startLine,
      endLine: finding.endLine,
      title: finding.title,
    });
  }
  return awaiting;
}

function acceptedFromLedger(ledger: FindingLedger): AcceptedThisRun[] {
  return ledger.accepted.map((entry) => {
    const detail = capFindingDetail(entry.placement.finding.detail);
    return {
      id: entry.findingId,
      path: entry.placement.finding.file,
      startLine: entry.placement.finding.startLine,
      endLine: entry.placement.finding.endLine,
      title: entry.placement.finding.title,
      ...(detail != null ? { detail } : {}),
      url: entry.placement.inlineCommentUrl ?? "",
    };
  });
}

export function awaitingRelationTargets(params: {
  readonly specialist: SpecialistId;
  readonly report: SpecialistReport | null;
  readonly ledger: FindingLedger;
  readonly inventory: FindingInventory;
  readonly shownFindingIds?: ReadonlySet<string>;
}): ReadonlyMap<string, readonly FindingId[]> {
  const accepted = acceptedFromLedger(params.ledger);
  const targets = new Map<string, readonly FindingId[]>();
  for (const candidate of awaitingCandidates(params.specialist, params.report, params.ledger)) {
    const ids = retrievalCandidateIds(candidate, params.inventory, accepted).filter(
      (id) => params.shownFindingIds == null || params.shownFindingIds.has(id),
    );
    if (ids.length > 0) targets.set(candidate.candidateId, ids);
  }
  return targets;
}

export function hydrateAcceptedCandidates(params: {
  readonly specialist: SpecialistId;
  readonly report: SpecialistReport | null;
  readonly explicitFindings: readonly SubmittedFinding[];
  readonly dispositions: readonly HydratedDisposition[];
}) {
  const explicitIds = new Set<string>(
    params.explicitFindings.map((entry) => submittedCandidateId(params.specialist, entry)),
  );
  const hydrated: SubmittedFinding[] = [];
  for (const disposition of params.dispositions) {
    if (disposition.verdict !== "accepted") continue;
    const carriesHydration =
      disposition.severity != null ||
      disposition.severityRationale != null ||
      disposition.relation != null;
    if (explicitIds.has(disposition.candidateId)) {
      if (carriesHydration) {
        return {
          ok: false as const,
          error: `accepted disposition ${disposition.candidateId} cannot set severity, severityRationale, or relation when the finding is also in findings`,
        };
      }
      continue;
    }
    const rows = (params.report?.findings ?? []).filter(
      (row) =>
        candidateFindingId({ specialist: params.specialist, ...row }) === disposition.candidateId,
    );
    if (rows.length === 0) {
      return {
        ok: false as const,
        error: `accepted disposition ${disposition.candidateId} does not match any specialist report finding`,
      };
    }
    if (rows.length > 1) {
      return {
        ok: false as const,
        error: `accepted disposition ${disposition.candidateId} matches multiple specialist report findings; pass the finding explicitly in findings`,
      };
    }
    const row = rows[0];
    if (row == null) {
      return {
        ok: false as const,
        error: `accepted disposition ${disposition.candidateId} does not match any specialist report finding`,
      };
    }
    if (
      disposition.severity != null &&
      (disposition.severityRationale == null || disposition.severityRationale.trim().length === 0)
    ) {
      return {
        ok: false as const,
        error: `accepted disposition ${disposition.candidateId} sets severity without severityRationale`,
      };
    }
    if (disposition.severityRationale != null && disposition.severity == null) {
      return {
        ok: false as const,
        error: `accepted disposition ${disposition.candidateId} sets severityRationale without severity`,
      };
    }
    hydrated.push({
      finding: {
        severity: disposition.severity ?? row.suggestedSeverity,
        file: row.file,
        startLine: row.startLine,
        endLine: row.endLine,
        title: row.title,
        detail: row.detail,
        fixPrompt: row.fixPrompt,
        ...(row.suggestedCode != null ? { suggestedCode: row.suggestedCode } : {}),
        ...(row.confidence != null ? { confidence: row.confidence } : {}),
        ...(row.category != null ? { category: row.category } : {}),
        ...(disposition.severityRationale != null
          ? { severityRationale: disposition.severityRationale }
          : {}),
      },
      relation: disposition.relation ?? { kind: "new" },
    });
  }
  return { ok: true as const, submitted: [...params.explicitFindings, ...hydrated] };
}

export function dispositionMismatch(params: {
  readonly specialist: SpecialistId;
  readonly report: SpecialistReport | null;
  readonly ledger: FindingLedger;
  readonly findings: readonly SubmittedFinding[];
  readonly dispositions: readonly JudgmentDisposition[];
}): string | undefined {
  const expected = new Set<string>(
    awaitingCandidates(params.specialist, params.report, params.ledger).map((c) => c.candidateId),
  );
  const seen = new Set<string>();
  for (const disposition of params.dispositions) {
    if (seen.has(disposition.candidateId)) {
      return `disposition candidate ${disposition.candidateId} is repeated`;
    }
    seen.add(disposition.candidateId);
    if (!expected.has(disposition.candidateId)) {
      return `disposition candidate ${disposition.candidateId} is not awaiting judgment`;
    }
  }
  for (const candidateId of expected) {
    if (!seen.has(candidateId)) return `disposition missing for candidate ${candidateId}`;
  }
  const accepted = new Set(
    params.dispositions.filter((d) => d.verdict === "accepted").map((d) => d.candidateId),
  );
  const published = new Set<string>(
    params.findings.map((entry) => submittedCandidateId(params.specialist, entry)),
  );
  for (const candidateId of published) {
    if (!accepted.has(candidateId)) {
      return `published finding ${candidateId} has no accepted disposition`;
    }
  }
  for (const candidateId of accepted) {
    if (!published.has(candidateId)) {
      return `accepted disposition ${candidateId} is not in the published batch`;
    }
  }
  return undefined;
}

export function dispositionNote(note: string | undefined): string | undefined {
  if (note == null) return undefined;
  const redacted = redactReviewText(note);
  if (redacted !== note) return undefined;
  const capped = redacted.slice(0, REVIEW_DISPOSITION_NOTE_MAX_CHARS);
  return capped.length === 0 ? undefined : capped;
}

export function storedDispositions(params: {
  readonly specialist: SpecialistId;
  readonly dispositions: readonly JudgmentDisposition[];
  readonly awaiting: readonly AwaitingCandidate[];
  readonly ledger: FindingLedger;
}): readonly StoredDisposition[] {
  return params.dispositions.map((disposition) => {
    const note = dispositionNote(disposition.note);
    let id = disposition.candidateId;
    if (disposition.verdict === "accepted") {
      const candidate = params.awaiting.find((entry) => entry.candidateId === id);
      if (candidate != null) {
        const accepted = params.ledger.accepted.find(
          (entry) =>
            entry.source === params.specialist && sameIdentity(entry.placement.finding, candidate),
        );
        const reaffirmed = params.ledger.reaffirmed.find(
          (entry) =>
            entry.source === params.specialist && sameIdentity(entry.placement.finding, candidate),
        );
        id = accepted?.findingId ?? reaffirmed?.id ?? id;
      }
    }
    return {
      id,
      verdict: disposition.verdict,
      reason: disposition.reason,
      ...(note != null ? { note } : {}),
    };
  });
}

export function slimAcceptedFindings(
  outcome: { readonly specialist: SpecialistId; readonly report: SpecialistReport },
  ledger: FindingLedger,
): {
  readonly json: string;
  readonly count: number;
  readonly awaiting: readonly AwaitingCandidate[];
} {
  const findings = outcome.report.findings;
  const awaiting = awaitingCandidates(outcome.specialist, outcome.report, ledger);
  if (findings.length === 0) {
    return { json: JSON.stringify(outcome.report, null, 2), count: 0, awaiting };
  }
  const published = ledger.accepted.filter(
    (placement) => placement.kind === "posted" || placement.kind === "resumed",
  );
  let count = 0;
  const slimmed: readonly (SpecialistReport["findings"][number] | AcceptedFindingSlimReference)[] =
    findings.map((finding) => {
      const match = published.find(
        (placement) =>
          sameIdentity(placement.placement.finding, finding) &&
          placement.placement.finding.detail === finding.detail,
      );
      if (match == null) return finding;
      count += 1;
      return {
        findingId: match.findingId,
        file: finding.file,
        startLine: finding.startLine,
        endLine: finding.endLine,
        title: finding.title,
      };
    });
  return {
    json: JSON.stringify(
      count === 0 ? outcome.report : { ...outcome.report, findings: slimmed },
      null,
      2,
    ),
    count,
    awaiting,
  };
}

export type MaterializedBriefSlice = DeliveredFileRead & {
  readonly symbol?: string;
  readonly why: string;
};

type SliceRequest = {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly symbol?: string;
  readonly why: string;
};

function isRangeCoveredBySeedExcerpts(
  excerpts: ChangedFileSeed["excerpts"],
  normalizedPath: string,
  startLine: number,
  endLine: number,
): boolean {
  for (const excerpt of excerpts) {
    if (normalizeEvidencePath(excerpt.path) !== normalizedPath) continue;
    if (excerpt.startLine > startLine || excerpt.endLine < endLine) continue;
    const clampedOverlap = excerpt.clampedLines?.some(
      (line) => line >= startLine && line <= endLine,
    );
    if (!clampedOverlap) return true;
  }
  return false;
}

function mergeSliceRequests(
  requests: readonly SliceRequest[],
  maxLinesPerSlice: number,
): SliceRequest[] {
  const pathOrder: string[] = [];
  const byPath = new Map<string, SliceRequest[]>();
  for (const request of requests) {
    let bucket = byPath.get(request.path);
    if (!bucket) {
      bucket = [];
      byPath.set(request.path, bucket);
      pathOrder.push(request.path);
    }
    bucket.push(request);
  }

  const mergedAll: SliceRequest[] = [];
  for (const slicePath of pathOrder) {
    const sorted = (byPath.get(slicePath) ?? []).toSorted(
      (a, b) => a.startLine - b.startLine || a.endLine - b.endLine,
    );
    const merged: SliceRequest[] = [];
    for (const item of sorted) {
      const prev = merged.at(-1);
      if (
        prev != null &&
        item.startLine <= prev.endLine + BRIEF_SLICE_ANCHOR_PADDING_LINES &&
        Math.max(prev.endLine, item.endLine) - prev.startLine + 1 <= maxLinesPerSlice
      ) {
        const whyParts = [...new Set([prev.why, item.why])];
        const joinedWhy = whyParts.join("; ");
        const why = joinedWhy.length <= 300 ? joinedWhy : prev.why;
        const symbol = prev.symbol ?? item.symbol;
        merged[merged.length - 1] = {
          path: slicePath,
          startLine: prev.startLine,
          endLine: Math.max(prev.endLine, item.endLine),
          why,
          ...(symbol != null ? { symbol } : {}),
        };
      } else {
        merged.push(item);
      }
    }
    mergedAll.push(...merged);
  }
  return mergedAll;
}

const GENERIC_SURROUNDING_SYMBOLS = new Set([
  "init",
  "main",
  "test",
  "tests",
  "setup",
  "index",
  "default",
  "constructor",
  "toString",
  "valueOf",
  "render",
  "parse",
  "format",
  "create",
  "update",
  "delete",
  "remove",
  "close",
  "start",
  "stop",
  "reset",
  "build",
  "check",
  "apply",
  "handle",
  "config",
  "options",
  "params",
  "result",
  "error",
  "state",
  "props",
]);

const GENERIC_SIBLING_BASENAMES = new Set([
  "index",
  "types",
  "type",
  "utils",
  "util",
  "helpers",
  "helper",
  "constants",
  "constant",
  "config",
  "settings",
  "main",
  "mod",
  "__init__",
  "app",
  "server",
  "client",
  "schema",
  "schemas",
  "errors",
  "error",
]);

const RELATIVE_IMPORT_RE =
  /(?:(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|require\s*\(\s*)["'](\.\.?\/[^"'`\s]+)["']/g;

const IMPORT_EXTENSION_CANDIDATES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
  ".py",
  ".go",
  ".rs",
] as const;

function stripFileExtension(basename: string): string {
  const dot = basename.lastIndexOf(".");
  return dot > 0 ? basename.slice(0, dot) : basename;
}

function resolveRelativeCheckoutImport(
  fromPath: string,
  specifier: string,
  checkoutPaths: ReadonlySet<string>,
): string | null {
  const cleaned = specifier.split(/[?#]/)[0] ?? "";
  if (cleaned.length === 0) return null;
  const baseDir = path.posix.dirname(normalizeEvidencePath(fromPath));
  const rawJoined = normalizeEvidencePath(path.posix.normalize(path.posix.join(baseDir, cleaned)));
  if (rawJoined.startsWith("../") || rawJoined === "..") return null;
  const stem = rawJoined.replace(/\.(?:m?js|cjs|jsx|ts|tsx)$/i, "");
  for (const base of rawJoined === stem ? [rawJoined] : [rawJoined, stem]) {
    for (const ext of IMPORT_EXTENSION_CANDIDATES) {
      const candidate = `${base}${ext}`;
      if (checkoutPaths.has(candidate)) return candidate;
    }
  }
  return null;
}

function isTestPathForStem(candidatePath: string, stemLower: string): boolean {
  const baseLower = path.posix.basename(candidatePath).toLowerCase();
  const baseStem = stripFileExtension(baseLower);
  return (
    baseStem === `${stemLower}.test` ||
    baseStem === `${stemLower}.spec` ||
    baseStem === `${stemLower}_test` ||
    baseStem === `test_${stemLower}` ||
    baseStem === `${stemLower}test` ||
    baseStem === `${stemLower}spec` ||
    baseStem === stemLower
  );
}

type SurroundingCandidate = {
  readonly path: string;
  readonly priority: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly why: string;
  readonly symbol?: string;
};

const MAX_SURROUNDING_SYMBOLS = 60;
const MAX_SURROUNDING_GREP_MATCHES = 200;
const CALLER_CONTEXT_BEFORE_LINES = 15;
const EXCLUDED_RECON_TOOLS = new Set([
  "changed_file_seed",
  "changed_file_diff_seed",
  "brief_context_slice",
]);

function symbolsForChangedFile(
  filePath: string,
  reader: PinnedRepositoryReader,
  diffRangesByPath: ReadonlyMap<string, readonly (readonly [number, number])[]>,
): string[] {
  const symbols = reader.lookupSymbolsInFile?.(filePath) ?? [];
  if (symbols.length === 0) return [];
  const indexedRanges = reader.diffIndex.files.get(filePath)?.commentableRightLineRanges;
  const ranges =
    indexedRanges != null && indexedRanges.length > 0
      ? indexedRanges
      : (diffRangesByPath.get(filePath) ?? []);
  const boundaries = symbols.filter((sym) => sym.kind !== "variable");
  const hunkTouched: string[] = [];
  const other: string[] = [];
  const seen = new Set<string>();

  const isUsefulName = (rawName: string): string | null => {
    const name = rawName.trim();
    if (
      name.length < 4 ||
      seen.has(name) ||
      GENERIC_SURROUNDING_SYMBOLS.has(name) ||
      !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)
    ) {
      return null;
    }
    return name;
  };

  if (ranges.length > 0) {
    for (const [rawStart, rawEnd] of ranges) {
      const rStart = Math.max(1, Math.min(rawStart, rawEnd));
      const rEnd = Math.max(rStart, rawEnd);
      let enclosing: (typeof boundaries)[number] | undefined;
      for (const sym of boundaries) {
        if (sym.line <= rStart) enclosing = sym;
        else if (sym.line <= rEnd) {
          const name = isUsefulName(sym.name);
          if (name != null) {
            seen.add(name);
            hunkTouched.push(name);
          }
        } else {
          break;
        }
      }
      if (enclosing != null) {
        const name = isUsefulName(enclosing.name);
        if (name != null) {
          seen.add(name);
          hunkTouched.push(name);
        }
      }
    }
  }

  for (const sym of boundaries) {
    const name = isUsefulName(sym.name);
    if (name != null) {
      seen.add(name);
      other.push(name);
    }
  }
  return [...hunkTouched, ...other];
}

function collectRoundRobinSymbols(
  changedSourceFiles: readonly { readonly path: string }[],
  reader: PinnedRepositoryReader,
  diffRangesByPath: ReadonlyMap<string, readonly (readonly [number, number])[]>,
  maxSymbols: number,
): { readonly symbols: string[]; readonly sourceByName: Map<string, string> } {
  const perFile = changedSourceFiles.map((file) => ({
    path: normalizeEvidencePath(file.path),
    names: symbolsForChangedFile(file.path, reader, diffRangesByPath),
  }));
  const symbols: string[] = [];
  const seen = new Set<string>();
  const sourceByName = new Map<string, string>();
  let depth = 0;
  while (symbols.length < maxSymbols) {
    let addedAtDepth = false;
    for (const entry of perFile) {
      if (symbols.length >= maxSymbols) break;
      const name = entry.names[depth];
      if (name == null) continue;
      addedAtDepth = true;
      if (seen.has(name)) continue;
      seen.add(name);
      symbols.push(name);
      sourceByName.set(name, entry.path);
    }
    if (!addedAtDepth) break;
    depth += 1;
  }
  return { symbols, sourceByName };
}

function isIdentChar(ch: string | undefined): boolean {
  if (ch == null) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function matchesSymbolToken(line: string, token: string): boolean {
  let index = line.indexOf(token);
  while (index !== -1) {
    const before = index > 0 ? line[index - 1] : undefined;
    const after = index + token.length < line.length ? line[index + token.length] : undefined;
    if (!isIdentChar(before) && !isIdentChar(after)) return true;
    index = line.indexOf(token, index + 1);
  }
  return false;
}

export async function buildSurroundingContextSlices(params: {
  readonly reader: PinnedRepositoryReader;
  readonly changedFileSeed: ChangedFileSeed;
  readonly read: (window: GovernedReadWindow) => Promise<DeliveredFileRead | null>;
  readonly headSha: string;
  readonly maxTotalBytes?: number;
  readonly maxFiles?: number;
  readonly maxLinesPerFile?: number;
}): Promise<MaterializedBriefSlice[]> {
  const maxTotalBytes = params.maxTotalBytes ?? SURROUNDING_CONTEXT_MAX_TOTAL_BYTES;
  const maxFiles = params.maxFiles ?? SURROUNDING_CONTEXT_MAX_FILES;
  const maxLinesPerFile = params.maxLinesPerFile ?? SURROUNDING_CONTEXT_MAX_LINES_PER_FILE;
  if (maxTotalBytes <= 0 || maxFiles <= 0 || maxLinesPerFile <= 0) return [];

  const checkoutPaths = params.reader.sortedCheckoutPaths;
  const checkoutPathSet = params.reader.checkoutPaths;
  if (checkoutPaths.length === 0) return [];

  const changedPathSet = new Set(
    params.reader.changedFiles.map((file) => normalizeEvidencePath(file.path)),
  );
  const isEligibleSurroundingPath = (candidatePath: string): boolean => {
    const normalized = normalizeEvidencePath(candidatePath);
    return (
      normalized.length > 0 &&
      !changedPathSet.has(normalized) &&
      !isSensitivePath(normalized) &&
      !isGeneratedOrLockfilePath(normalized) &&
      params.reader.isPathInCheckout(normalized)
    );
  };

  const candidatesByPath = new Map<string, SurroundingCandidate>();
  const recordCandidate = (candidate: SurroundingCandidate) => {
    const existing = candidatesByPath.get(candidate.path);
    if (existing == null || candidate.priority < existing.priority) {
      candidatesByPath.set(candidate.path, candidate);
    }
  };

  for (const excerpt of params.changedFileSeed.excerpts) {
    RELATIVE_IMPORT_RE.lastIndex = 0;
    for (const match of excerpt.content.matchAll(RELATIVE_IMPORT_RE)) {
      const specifier = match[1];
      if (!specifier) continue;
      const resolved = resolveRelativeCheckoutImport(excerpt.path, specifier, checkoutPathSet);
      if (resolved == null || !isEligibleSurroundingPath(resolved)) continue;
      recordCandidate({
        path: resolved,
        priority: 1,
        startLine: 1,
        endLine: maxLinesPerFile,
        why: `Imported by changed file ${excerpt.path}.`,
      });
    }
  }

  const changedSourceFiles = params.reader.changedFiles.filter((file) => {
    if (file.status === "deleted") return false;
    const normalized = normalizeEvidencePath(file.path);
    return (
      !isSensitivePath(normalized) &&
      !isGeneratedOrLockfilePath(normalized) &&
      !REVIEW_RISK_PATH_PATTERNS.test.some((pattern) => pattern.test(normalized)) &&
      !isDocsOnlyPath(normalized)
    );
  });

  const basenameTargets = new Map<string, string>();
  const stemTargets = new Map<string, string>();
  const changedDirs = new Map<string, string>();
  for (const file of changedSourceFiles) {
    const normalized = normalizeEvidencePath(file.path);
    const baseLower = path.posix.basename(normalized).toLowerCase();
    const stemLower = stripFileExtension(baseLower);
    const dir = path.posix.dirname(normalized);
    if (dir !== "." && !changedDirs.has(dir)) changedDirs.set(dir, normalized);
    if (stemLower.length >= 3 && !GENERIC_SIBLING_BASENAMES.has(stemLower)) {
      if (!basenameTargets.has(baseLower)) basenameTargets.set(baseLower, normalized);
      if (!stemTargets.has(stemLower)) stemTargets.set(stemLower, normalized);
    }
  }

  if (basenameTargets.size > 0 || stemTargets.size > 0 || changedDirs.size > 0) {
    for (const candidatePath of checkoutPaths) {
      if (!isEligibleSurroundingPath(candidatePath)) continue;
      const baseLower = path.posix.basename(candidatePath).toLowerCase();
      const siblingSource = basenameTargets.get(baseLower);
      if (siblingSource != null) {
        recordCandidate({
          path: candidatePath,
          priority: 2,
          startLine: 1,
          endLine: maxLinesPerFile,
          why: `Sibling file sharing basename with changed file ${siblingSource}.`,
        });
      }
      if (REVIEW_RISK_PATH_PATTERNS.test.some((pattern) => pattern.test(candidatePath))) {
        for (const [stemLower, sourcePath] of stemTargets) {
          if (isTestPathForStem(candidatePath, stemLower)) {
            recordCandidate({
              path: candidatePath,
              priority: 2,
              startLine: 1,
              endLine: maxLinesPerFile,
              why: `Candidate test file for changed file ${sourcePath}.`,
            });
            break;
          }
        }
      } else {
        const dir = path.posix.dirname(candidatePath);
        const dirSource = changedDirs.get(dir);
        if (dirSource != null && !isDocsOnlyPath(candidatePath)) {
          recordCandidate({
            path: candidatePath,
            priority: 3,
            startLine: 1,
            endLine: maxLinesPerFile,
            why: `Neighboring module in the same directory as changed file ${dirSource}.`,
          });
        }
      }
    }
  }

  if (typeof params.reader.grepLiteral === "function") {
    const diffRangesByPath = new Map<string, readonly (readonly [number, number])[]>();
    for (const diff of params.changedFileSeed.diffs ?? []) {
      const parsed = parseCommentableRightLineRanges(diff.diff);
      if (parsed.length > 0) diffRangesByPath.set(diff.path, parsed);
    }
    await params.reader.whenSymbolIndexReady?.();
    const { symbols: symbolNames, sourceByName: symbolSourceByName } = collectRoundRobinSymbols(
      changedSourceFiles,
      params.reader,
      diffRangesByPath,
      MAX_SURROUNDING_SYMBOLS,
    );

    const importTokens: string[] = [];
    const importSourceByToken = new Map<string, string>();
    for (const [stemLower, sourcePath] of stemTargets) {
      const token = `/${stemLower}`;
      if (!importSourceByToken.has(token)) {
        importTokens.push(token);
        importSourceByToken.set(token, sourcePath);
      }
    }
    const allQueries = [...symbolNames, ...importTokens].slice(0, MAX_SURROUNDING_SYMBOLS + 24);

    const firstQuery = allQueries[0];
    if (firstQuery != null) {
      const grepResult = await params.reader
        .grepLiteral({
          query: firstQuery,
          queries: allQueries,
          maxResults: MAX_SURROUNDING_GREP_MATCHES,
          excludePaths: [...changedPathSet],
        })
        .catch(() => null);
      if (grepResult && grepResult.matches.length > 0) {
        const symbolNamesByLength = [...symbolNames].toSorted((a, b) => b.length - a.length);
        const hitsByPath = new Map<
          string,
          {
            anchorLine: number;
            symbol?: string;
            source?: string;
            viaImport?: boolean;
          }
        >();
        for (const match of grepResult.matches) {
          const normalized = normalizeEvidencePath(match.path);
          if (!isEligibleSurroundingPath(normalized)) continue;
          const matchedSymbol = symbolNamesByLength.find((name) =>
            matchesSymbolToken(match.text, name),
          );
          const matchedImport =
            matchedSymbol == null
              ? importTokens.find((token) => match.text.toLowerCase().includes(token))
              : undefined;
          if (matchedSymbol == null && matchedImport == null) continue;
          const slot = hitsByPath.get(normalized);
          if (slot == null) {
            hitsByPath.set(normalized, {
              anchorLine: match.line,
              ...(matchedSymbol != null
                ? { symbol: matchedSymbol, source: symbolSourceByName.get(matchedSymbol) }
                : matchedImport != null
                  ? { source: importSourceByToken.get(matchedImport), viaImport: true }
                  : {}),
            });
          } else if (matchedSymbol != null) {
            if (slot.symbol == null || matchedSymbol.length > slot.symbol.length) {
              slot.symbol = matchedSymbol;
              slot.source = symbolSourceByName.get(matchedSymbol);
              slot.viaImport = false;
              slot.anchorLine = match.line;
            } else if (matchedSymbol === slot.symbol) {
              slot.anchorLine = Math.min(slot.anchorLine, match.line);
            }
          } else if (slot.symbol == null) {
            slot.anchorLine = Math.min(slot.anchorLine, match.line);
          }
        }
        for (const [callerPath, hit] of hitsByPath) {
          const startLine = Math.max(1, hit.anchorLine - CALLER_CONTEXT_BEFORE_LINES);
          const endLine = startLine + maxLinesPerFile - 1;
          const isTest = REVIEW_RISK_PATH_PATTERNS.test.some((pattern) => pattern.test(callerPath));
          recordCandidate({
            path: callerPath,
            priority: isTest ? 2 : hit.viaImport ? 1 : 0,
            startLine,
            endLine,
            why:
              hit.symbol != null && hit.source != null
                ? `References changed symbol \`${hit.symbol}\` from ${hit.source}.`
                : hit.source != null
                  ? `Imports or references changed module ${hit.source}.`
                  : "References symbol(s) defined in changed files.",
            ...(hit.symbol != null ? { symbol: hit.symbol } : {}),
          });
        }
      }
    }
  }

  const ordered = [...candidatesByPath.values()]
    .toSorted((a, b) => a.priority - b.priority || a.path.localeCompare(b.path))
    .slice(0, maxFiles);

  const fetched = await mapBounded(ordered, SLICE_IO_CONCURRENCY, async (candidate) => ({
    candidate,
    delivered: await params
      .read({
        path: candidate.path,
        startLine: candidate.startLine,
        endLine: candidate.endLine,
        headSha: params.headSha,
        allowLineWindowTruncation: true,
      })
      .catch(() => null),
  }));

  const slices: MaterializedBriefSlice[] = [];
  let remainingBytes = maxTotalBytes;
  for (const { candidate, delivered } of fetched) {
    if (remainingBytes <= 0) break;
    if (delivered == null || delivered.content.length === 0) continue;
    if (
      isRangeCoveredBySeedExcerpts(
        params.changedFileSeed.excerpts,
        candidate.path,
        delivered.startLine,
        delivered.endLine,
      )
    ) {
      continue;
    }
    const bytes = Buffer.byteLength(delivered.content, "utf8");
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    slices.push({
      ...delivered,
      tool: "brief_context_slice",
      why: candidate.why,
      ...(candidate.symbol != null ? { symbol: candidate.symbol } : {}),
    });
  }
  return slices;
}

export async function materializeBriefContextSlices(params: {
  readonly brief: SpecialistBrief;
  readonly specialist: SpecialistId;
  readonly changedFileSeed: ChangedFileSeed;
  readonly reader: Pick<PinnedRepositoryReader, "isPathInCheckout" | "changedFileByPath">;
  readonly read: (window: GovernedReadWindow) => Promise<DeliveredFileRead | null>;
  readonly headSha: string;
  readonly reconReads?: readonly EvidenceRead[];
  readonly extraSlices?: readonly MaterializedBriefSlice[];
  readonly maxLinesPerSlice?: number;
  readonly maxTotalBytes?: number;
}): Promise<MaterializedBriefSlice[]> {
  const maxLinesPerSlice = params.maxLinesPerSlice ?? BRIEF_SLICE_MAX_LINES;
  const maxTotalBytes = params.maxTotalBytes ?? BRIEF_SLICE_MAX_TOTAL_BYTES;
  if (maxLinesPerSlice <= 0 || maxTotalBytes <= 0) return [];

  const candidates: SliceRequest[] = [];
  const pushCandidate = (raw: {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly symbol?: string;
    readonly why: string;
    readonly padNarrow?: boolean;
  }) => {
    const normalized = normalizeEvidencePath(raw.path.trim());
    if (
      normalized.length === 0 ||
      isSensitivePath(normalized) ||
      params.reader.changedFileByPath.get(normalized)?.status === "deleted" ||
      !params.reader.isPathInCheckout(normalized)
    ) {
      return;
    }
    let startLine = Math.max(1, raw.startLine);
    let endLine = Math.max(startLine, raw.endLine);
    if (raw.padNarrow && endLine - startLine + 1 <= BRIEF_SLICE_ANCHOR_PADDING_LINES) {
      startLine = Math.max(1, startLine - BRIEF_SLICE_ANCHOR_PADDING_LINES);
      endLine += BRIEF_SLICE_ANCHOR_PADDING_LINES;
    }
    endLine = Math.min(endLine, startLine + maxLinesPerSlice - 1);
    if (
      isRangeCoveredBySeedExcerpts(params.changedFileSeed.excerpts, normalized, startLine, endLine)
    ) {
      return;
    }
    const symbol = raw.symbol?.trim();
    const why = raw.why.trim() || "Referenced by reconnaissance.";
    candidates.push({
      path: normalized,
      startLine,
      endLine,
      why,
      ...(symbol != null && symbol.length > 0 ? { symbol } : {}),
    });
  };

  for (const slice of params.brief.contextSlices ?? []) {
    if (slice.lenses != null && !slice.lenses.includes(params.specialist)) continue;
    pushCandidate(slice);
  }
  for (const risk of params.brief.riskAreas) {
    if (risk.anchors == null || risk.anchors.length === 0) continue;
    if (risk.lenses != null && !risk.lenses.includes(params.specialist)) continue;
    for (const anchor of risk.anchors) {
      pushCandidate({ ...anchor, why: risk.area, padNarrow: true });
    }
  }
  for (const readEntry of params.reconReads ?? []) {
    if (EXCLUDED_RECON_TOOLS.has(readEntry.tool)) continue;
    if (readEntry.startLine == null || readEntry.endLine == null) continue;
    pushCandidate({
      path: readEntry.path,
      startLine: readEntry.startLine,
      endLine: readEntry.endLine,
      why: "Opened during reconnaissance.",
    });
  }

  const merged = mergeSliceRequests(candidates, maxLinesPerSlice);
  const fetched = await mapBounded(merged, SLICE_IO_CONCURRENCY, async (request) => ({
    request,
    delivered: await params
      .read({
        path: request.path,
        startLine: request.startLine,
        endLine: request.endLine,
        headSha: params.headSha,
        allowLineWindowTruncation: true,
      })
      .catch(() => null),
  }));

  const slices: MaterializedBriefSlice[] = [];
  let remainingBytes = maxTotalBytes;

  for (const { request, delivered } of fetched) {
    if (remainingBytes <= 0) break;
    if (delivered == null || delivered.content.length === 0) continue;
    if (
      isRangeCoveredBySeedExcerpts(
        params.changedFileSeed.excerpts,
        request.path,
        delivered.startLine,
        delivered.endLine,
      )
    ) {
      continue;
    }
    const bytes = Buffer.byteLength(delivered.content, "utf8");
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    slices.push({
      ...delivered,
      tool: "brief_context_slice",
      why: request.why,
      ...(request.symbol != null ? { symbol: request.symbol } : {}),
    });
  }

  for (const extra of params.extraSlices ?? []) {
    if (remainingBytes <= 0) break;
    const normalized = normalizeEvidencePath(extra.path);
    if (
      isSensitivePath(normalized) ||
      params.reader.changedFileByPath.get(normalized)?.status === "deleted" ||
      !params.reader.isPathInCheckout(normalized)
    ) {
      continue;
    }
    if (
      isRangeCoveredBySeedExcerpts(
        params.changedFileSeed.excerpts,
        normalized,
        extra.startLine,
        extra.endLine,
      ) ||
      isRangeCoveredBySeedExcerpts(slices, normalized, extra.startLine, extra.endLine)
    ) {
      continue;
    }
    const bytes = Buffer.byteLength(extra.content, "utf8");
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    slices.push(extra);
  }
  return slices;
}

export function recordMaterializedBriefSlices(
  ledger: EvidenceLedger,
  slices: readonly MaterializedBriefSlice[],
) {
  for (const slice of slices) recordDeliveredFileRead(ledger, slice);
}

export type CitedExcerpt = {
  readonly candidateId: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
};

function excerptWindow(
  candidate: { readonly startLine: number; readonly endLine: number },
  contextLines: number,
  maxLinesPerExcerpt: number,
) {
  const span = candidate.endLine - candidate.startLine + 1;
  if (span > maxLinesPerExcerpt) {
    return {
      startLine: Math.max(1, candidate.endLine - maxLinesPerExcerpt + 1),
      endLine: candidate.endLine,
    };
  }
  let startLine = Math.max(1, candidate.startLine - contextLines);
  let endLine = Math.min(candidate.endLine + contextLines, startLine + maxLinesPerExcerpt - 1);
  if (endLine < candidate.endLine) {
    endLine = candidate.endLine;
    startLine = Math.max(1, endLine - maxLinesPerExcerpt + 1);
  }
  if (startLine > candidate.startLine) startLine = candidate.startLine;
  return { startLine, endLine };
}

export async function loadCitedExcerpts(params: {
  readonly specialist: SpecialistId;
  readonly report: SpecialistReport;
  readonly findingLedger: FindingLedger;
  readonly evidenceLedger: EvidenceLedger;
  readonly read: (window: GovernedReadWindow) => Promise<DeliveredFileRead | null>;
  readonly headSha: string;
  readonly contextLines?: number;
  readonly maxLinesPerExcerpt?: number;
  readonly maxTotalBytes?: number;
}): Promise<CitedExcerpt[]> {
  const contextLines = params.contextLines ?? JUDGMENT_EXCERPT_CONTEXT_LINES;
  const maxLinesPerExcerpt = params.maxLinesPerExcerpt ?? JUDGMENT_EXCERPT_MAX_LINES;
  let remainingBytes = params.maxTotalBytes ?? JUDGMENT_EXCERPT_MAX_TOTAL_BYTES;
  const eligible = awaitingCandidates(
    params.specialist,
    params.report,
    params.findingLedger,
  ).filter((candidate) =>
    params.evidenceLedger.covers(candidate.file, candidate.startLine, candidate.endLine),
  );
  const fetched = await mapBounded(eligible, SLICE_IO_CONCURRENCY, async (candidate) => {
    const window = excerptWindow(candidate, contextLines, maxLinesPerExcerpt);
    const delivered = await params
      .read({
        path: candidate.file,
        startLine: window.startLine,
        endLine: window.endLine,
        headSha: params.headSha,
        allowLineWindowTruncation: true,
      })
      .catch(() => null);
    return { candidate, delivered };
  });
  const excerpts: CitedExcerpt[] = [];
  for (const { candidate, delivered } of fetched) {
    if (delivered == null) continue;
    const bytes = Buffer.byteLength(delivered.content, "utf8");
    if (bytes > remainingBytes) break;
    remainingBytes -= bytes;
    excerpts.push({
      candidateId: candidate.candidateId,
      path: delivered.path,
      startLine: delivered.startLine,
      endLine: delivered.endLine,
      content: delivered.content,
    });
  }
  return excerpts;
}

const PROMPT_INVENTORY_CAP = 150;

export type JudgmentInventory = {
  readonly completeness: InventoryCompleteness;
  readonly json: string;
  readonly count: number;
  readonly omitted: number;
  readonly shownFindingIds: ReadonlySet<string>;
};

type PromptInventoryEntry = {
  readonly findingId: string;
  readonly status: "open" | "fixed" | "dismissed" | "accepted_this_run";
  readonly severity: InventoryFinding["severity"];
  readonly lens: InventoryFinding["lens"];
  readonly file: string;
  readonly previousFile?: string;
  readonly line: number | null;
  readonly title: string;
  readonly detail?: string;
};

function isLiveInventoryEntry(entry: PromptInventoryEntry): boolean {
  return entry.status === "open" || entry.status === "accepted_this_run";
}

export function judgmentInventory(
  inventory: FindingInventory,
  reportFindings: readonly Pick<ReviewFinding, "file">[],
  acceptedThisRun: readonly AcceptedPlacement[] = [],
): JudgmentInventory {
  const reportFiles = new Set(reportFindings.map((finding) => finding.file));
  const touchesReport = (entry: PromptInventoryEntry) =>
    reportFiles.has(entry.file) ||
    (entry.previousFile != null && reportFiles.has(entry.previousFile));
  const fromRun: PromptInventoryEntry[] = acceptedThisRun
    .filter((accepted) => !inventory.findings.has(accepted.findingId))
    .map((accepted) => {
      const { finding } = accepted.placement;
      const detail = capFindingDetail(finding.detail);
      return {
        findingId: accepted.findingId,
        status: "accepted_this_run",
        severity: finding.severity,
        lens: accepted.source,
        file: finding.file,
        line: finding.startLine,
        title: neutralizeMarkerEcho(finding.title),
        ...(detail != null ? { detail } : {}),
      };
    });
  const listed: PromptInventoryEntry[] = [
    ...[...inventory.findings.values()]
      .filter((finding) => finding.aliasOf == null)
      .map((finding): PromptInventoryEntry => {
        const includeDetail =
          finding.state === "open" &&
          (reportFiles.has(finding.path) ||
            (finding.previousPath != null && reportFiles.has(finding.previousPath)));
        return {
          findingId: finding.id,
          status:
            finding.state === "open"
              ? "open"
              : finding.resolution === "fixed"
                ? "fixed"
                : "dismissed",
          severity: finding.severity,
          lens: finding.lens,
          file: finding.path,
          ...(finding.previousPath != null ? { previousFile: finding.previousPath } : {}),
          line: finding.line,
          title: neutralizeMarkerEcho(finding.title),
          ...(includeDetail && finding.detail != null ? { detail: finding.detail } : {}),
        };
      }),
    ...fromRun,
  ].toSorted(
    (a, b) =>
      Number(touchesReport(b)) - Number(touchesReport(a)) ||
      Number(isLiveInventoryEntry(b)) - Number(isLiveInventoryEntry(a)) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.findingId.localeCompare(b.findingId),
  );
  const shown = listed.slice(0, PROMPT_INVENTORY_CAP);
  return {
    completeness: inventory.completeness,
    json: JSON.stringify(shown, null, 2),
    count: shown.length,
    omitted: listed.length - shown.length,
    shownFindingIds: new Set(shown.map((entry) => entry.findingId)),
  };
}

const declareDuplicateSchema = v.object({
  findingIds: v.pipe(
    v.array(v.string()),
    v.minLength(2),
    v.maxLength(10),
    v.description("Open finding IDs from the finding inventory that describe one defect."),
  ),
  reason: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1),
    v.maxLength(500),
    v.description("Why these findings describe the same defect."),
  ),
});

const REFUSAL_GUIDANCE = {
  inventory_incomplete:
    "The finding inventory is incomplete this run, so the server cleans up no duplicates.",
  too_few: "Name at least two different finding IDs.",
  unknown_finding: "Every ID must come from the finding inventory.",
  not_open: "Every finding must still be open.",
  not_thread: "Every finding must be an inline review thread. Summary-only findings cannot merge.",
  comments_incomplete: "A thread has more comments than the server can read, so it stays as it is.",
  aliased: "A finding is already tracked as a duplicate of a finding outside this group.",
  different_file: "The findings sit in different files.",
  not_overlapping: "The findings do not sit on overlapping lines.",
} as const satisfies Record<DuplicateCleanupRefusal, string>;

export type DeclareDuplicateToolResult =
  | Extract<DeclaredDuplicate, { readonly kind: "accepted" }>
  | { readonly kind: "refused"; readonly reason: DuplicateCleanupRefusal; readonly error: string }
  | {
      readonly kind: "wrong_phase";
      readonly code: "review.tool_wrong_phase";
      readonly phase: string;
      readonly allowed: readonly string[];
      readonly error: string;
    };

export function buildDeclareDuplicateTool(params: {
  readonly phaseRef: OrchestratorPhaseRef;
  readonly session: ReviewPublishSession;
  readonly serialize?: AsyncMutex;
}) {
  const piTool: PiTool = {
    name: "declare_duplicate",
    description:
      "Declare that two or more open findings in the finding inventory describe the same defect. The server checks the group, keeps one thread as the canonical finding, links each copy to it, and resolves copies nobody has replied to. The server picks the canonical thread, so ID order does not matter.",
    parameters: toToolParameters(declareDuplicateSchema),
  };
  const executor = async (args: Record<string, unknown>): Promise<DeclareDuplicateToolResult> => {
    const gate = assertPhaseToolAllowed(params.phaseRef.current, "declare_duplicate");
    if (!gate.ok) {
      return {
        kind: "wrong_phase",
        code: gate.code,
        phase: gate.phase,
        allowed: gate.allowed,
        error: gate.error,
      };
    }
    const parsed = parseToolInput(declareDuplicateSchema, args, {
      toolName: "declare_duplicate",
      errorTitle: "declare_duplicate validation failed:",
    });
    if (!parsed.ok) {
      throw new AppError({
        domain: "review",
        kind: "declare_duplicate_validation_failed",
        message: parsed.error,
      });
    }
    const run = async () => {
      const ids = parsed.value.findingIds;
      const findingIds = ids.filter(isFindingId);
      const declared: DeclaredDuplicate =
        findingIds.length === ids.length
          ? params.session.duplicateCleanup.declare(findingIds)
          : { kind: "refused", reason: "unknown_finding" };
      return declared.kind === "accepted"
        ? declared
        : { ...declared, error: REFUSAL_GUIDANCE[declared.reason] };
    };
    return params.serialize ? params.serialize.run(run) : run();
  };
  return { piTool, executor };
}

const publishSummarySchema = v.pick(createReviewPayloadSchema(), REVIEW_PUBLISH_SUMMARY_FIELDS);

export type PublishSummaryState = {
  published: boolean;
  check: FindingCheck | null;
  lastValidationError: string | null;
  stoppedReason: PublishStopReason | null;
};

export type PublishSummaryToolResult =
  | { readonly ok: true; readonly summaryCommentId: number }
  | { readonly ok: true; readonly duplicate: true }
  | {
      readonly ok: false;
      readonly reason: Extract<PublishSummaryOnlyResult, { readonly kind: "stopped" }>["reason"];
    }
  | {
      readonly ok: false;
      readonly code: "review.tool_wrong_phase";
      readonly phase: string;
      readonly allowed: readonly string[];
      readonly error: string;
    };

export function createPublishSummaryState(initial?: {
  readonly published?: boolean;
  readonly check?: FindingCheck | null;
}): PublishSummaryState {
  return {
    published: initial?.published ?? false,
    check: initial?.check ?? null,
    lastValidationError: null,
    stoppedReason: null,
  };
}

export function buildPublishSummaryTool(params: {
  readonly session: ReviewPublishSession;
  readonly phaseRef: OrchestratorPhaseRef;
  readonly state: PublishSummaryState;
  readonly getLedger: () => FindingLedger;
  readonly getCoverage: () => ReviewCoverage;
  readonly planSummary?: (plan: Omit<ReviewPublicationPlanCore, "plannedInlineBatches">) => void;
}) {
  const { state, getLedger, getCoverage, session, planSummary } = params;
  function failValidation(
    kind: "publish_summary_validation_failed" | "publish_summary_semantic_validation_failed",
    message: string,
  ): never {
    state.lastValidationError = message;
    throw new AppError({ domain: "review", kind, message });
  }
  const piTool: PiTool = {
    name: "publish_summary",
    description:
      "Publish the final review summary. Call it once, after every specialist batch is judged. You supply size, followUps, mergeability, and blastRadius; the findings come from accepted placements and the server writes the action line. A repeat call after success is a no-op.",
    parameters: toToolParameters(publishSummarySchema),
  };
  const executor = async (args: Record<string, unknown>): Promise<PublishSummaryToolResult> => {
    const gate = assertPhaseToolAllowed(params.phaseRef.current, "publish_summary");
    if (!gate.ok) {
      return {
        ok: false,
        code: gate.code,
        phase: gate.phase,
        allowed: gate.allowed,
        error: gate.error,
      };
    }
    if (state.published) return { ok: true, duplicate: true };
    const parsed = parseToolInput(publishSummarySchema, args, {
      toolName: "publish_summary",
      errorTitle: "publish_summary validation failed:",
    });
    if (!parsed.ok) failValidation("publish_summary_validation_failed", parsed.error);
    const ledger = getLedger();
    const full = v.safeParse(createReviewPayloadSchema(), {
      ...parsed.value,
      findings: ledgerFindings(ledger),
    });
    if (!full.success) {
      failValidation(
        "publish_summary_validation_failed",
        `${formatReviewValidationError(full.issues).message}\nFindings come from accepted placements, not from publish_summary arguments. Fix only size, followUps, mergeability, or blastRadius here; a findings issue means the ledger itself is invalid.`,
      );
    }
    const candidate: ReviewPayload = full.output;
    const validation = validateReviewPayload({
      payload: candidate,
      cachedDiffIndex: session.cachedDiffIndex,
      enforceInlineAnchorValidation: false,
    });
    if (!validation.ok) {
      failValidation("publish_summary_semantic_validation_failed", validation.message);
    }
    state.lastValidationError = null;
    const payload = redactReviewPayloadSecrets(candidate);
    if (planSummary != null) {
      const coverage = getCoverage();
      if (coverage.kind === "none") {
        throw toAppError(
          new AppError({
            domain: "review",
            kind: "summary_coverage_none",
            message: "Cannot publish a review summary when every specialist failed",
            context: { failedSpecialists: coverage.failed },
          }),
          {
            domain: "review",
            kind: "publish_summary_failed",
            context: { owner: session.ctx.owner, repo: session.ctx.repo, pr: session.ctx.prNumber },
          },
        );
      }
      const redactedPayload = redactReviewPayloadSecrets(redactWorkOutputArtifactPayload(payload));
      const redactedLedger = redactWorkOutputArtifactPayload(ledger);
      const redactedPolicyAlert =
        session.policyAlert === undefined ? undefined : redactOutboundSecrets(session.policyAlert);
      const declaredDuplicateGroups = session.duplicateCleanup.declaredGroups();
      planSummary({
        payload: redactedPayload,
        ledger: redactedLedger,
        coverage,
        ...(redactedPolicyAlert === undefined ? {} : { policyAlert: redactedPolicyAlert }),
        ...(declaredDuplicateGroups.length > 0 ? { declaredDuplicateGroups } : {}),
      });
      state.published = true;
      state.stoppedReason = null;
      return { ok: true, summaryCommentId: 0 };
    }
    let result: PublishSummaryOnlyResult;
    try {
      result = await publishReviewSummaryOnly(session, {
        payload,
        ledger,
        coverage: getCoverage(),
      });
    } catch (error) {
      throw toAppError(error, {
        domain: "review",
        kind: "publish_summary_failed",
        context: { owner: session.ctx.owner, repo: session.ctx.repo, pr: session.ctx.prNumber },
      });
    }
    if (result.kind === "stopped") {
      state.stoppedReason = result.reason;
      return { ok: false, reason: result.reason };
    }
    state.published = true;
    state.check = result.check;
    state.stoppedReason = null;
    return { ok: true, summaryCommentId: result.summaryCommentId };
  };
  return { piTool, executor };
}

const findingIdsParam = v.pipe(
  v.array(v.string()),
  v.minLength(1),
  v.description("Finding IDs from the finding inventory or from earlier accepted findings."),
);

const relationSchema = v.pipe(
  v.variant("kind", [
    v.object({ kind: v.literal("new") }),
    v.object({
      kind: v.literal("continues"),
      findingId: v.pipe(v.string(), v.description("The existing finding this one reports again.")),
    }),
    v.object({
      kind: v.literal("distinct_from"),
      findingIds: findingIdsParam,
      reason: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(500)),
    }),
    v.object({ kind: v.literal("uncertain"), findingIds: findingIdsParam }),
  ]),
  v.description(
    "How this finding relates to findings the pull request already has. Omit only for a finding with no existing finding nearby.",
  ),
);

const dispositionSchema = v.variant("verdict", [
  v.strictObject({
    candidateId: v.pipe(v.string(), v.minLength(1)),
    verdict: v.literal("accepted"),
    reason: v.literal("confirmed"),
    note: v.optional(v.pipe(v.string(), v.minLength(1))),
    severity: v.optional(reviewFindingEntries.severity),
    severityRationale: v.optional(
      v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1),
        v.maxLength(REVIEW_FINDING_SEVERITY_RATIONALE_MAX_CHARS),
      ),
    ),
    relation: v.optional(relationSchema),
  }),
  v.strictObject({
    candidateId: v.pipe(v.string(), v.minLength(1)),
    verdict: v.literal("rejected"),
    reason: v.picklist(REJECTED_DISPOSITION_REASONS),
    note: v.optional(v.pipe(v.string(), v.minLength(1))),
  }),
]);

const publishThreadSchema = v.object({
  findings: v.optional(
    v.array(
      v.object({
        ...reviewFindingEntries,
        severityRationale: v.pipe(
          v.string(),
          v.trim(),
          v.minLength(1),
          v.maxLength(REVIEW_FINDING_SEVERITY_RATIONALE_MAX_CHARS),
          v.description(
            "Required private sentence for the final severity. Stored with the finding and never rendered.",
          ),
        ),
        relation: v.optional(relationSchema),
        sourceCandidateId: v.optional(
          v.pipe(
            v.string(),
            v.minLength(1),
            v.description(
              "Awaiting candidateId this finding was judged from. Set when its file, lines, or title differ from that candidate, including every part of a compound split; several findings may share one sourceCandidateId. Omit for a same-identity edit.",
            ),
          ),
        ),
      }),
    ),
    [],
  ),
  dispositions: v.array(dispositionSchema),
});

const checkedFindingsSchema = v.object({
  findings: v.optional(v.array(reviewFindingSchema), []),
});

type OverlapQuestionReport = {
  readonly findingIndex: number;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
  readonly candidates: readonly OverlapCandidate[];
};

type RejectedRelationReport = {
  readonly findingIndex: number;
  readonly title: string;
  readonly reason: string;
};

export type PublishThreadToolResult =
  | FindingBatchResult
  | {
      readonly kind: "wrong_phase";
      readonly code: "review.tool_wrong_phase";
      readonly phase: string;
      readonly allowed: readonly string[];
      readonly error: string;
    };

function observationRelation(
  relation: v.InferOutput<typeof relationSchema> | undefined,
): ObservationRelation | string {
  if (relation == null || relation.kind === "new") return { kind: "new" };
  const ids = relation.kind === "continues" ? [relation.findingId] : relation.findingIds;
  const malformed = ids.filter((id) => !isFindingId(id));
  if (malformed.length > 0) return `Unknown finding ids ${malformed.join(", ")}.`;
  const findingIds = ids.filter(isFindingId);
  switch (relation.kind) {
    case "continues": {
      const [findingId] = findingIds;
      return findingId == null
        ? "A continues relation needs a finding id."
        : { kind: "continues", findingId };
    }
    case "distinct_from":
      return { kind: "distinct_from", findingIds, reason: relation.reason };
    case "uncertain":
      return { kind: "uncertain", findingIds };
    default: {
      const exhaustive: never = relation;
      return exhaustive;
    }
  }
}

function normalizedSubstance(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function repeatedInBatch(findings: readonly ReviewFinding[]): ReadonlySet<number> {
  const seen: ReviewFinding[] = [];
  const repeated = new Set<number>();
  const byPriority = findings
    .map((finding, index) => ({ finding, index }))
    .toSorted((left, right) =>
      compareReviewFindingsBySeverityFileLine(left.finding, right.finding),
    );
  for (const { finding, index } of byPriority) {
    const repeats = seen.some(
      (earlier) =>
        reviewFindingPlacementKey(earlier) === reviewFindingPlacementKey(finding) ||
        (earlier.file === finding.file &&
          earlier.startLine <= finding.endLine &&
          finding.startLine <= earlier.endLine &&
          normalizedSubstance(earlier.title) === normalizedSubstance(finding.title) &&
          normalizedSubstance(earlier.detail) === normalizedSubstance(finding.detail)),
    );
    if (repeats) repeated.add(index);
    seen.push(finding);
  }
  return repeated;
}

function severityMovement(report: SpecialistReport | null, findings: readonly ReviewFinding[]) {
  let severityRaised = 0;
  let severityLowered = 0;
  for (const finding of findings) {
    const matches = (report?.findings ?? []).filter((row) => sameIdentity(row, finding));
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match == null) continue;
    const judgedRank = REVIEW_SEVERITY_RANK[finding.severity];
    const suggestedRank = REVIEW_SEVERITY_RANK[match.suggestedSeverity];
    if (judgedRank < suggestedRank) severityRaised += 1;
    else if (judgedRank > suggestedRank) severityLowered += 1;
  }
  return { severityRaised, severityLowered };
}

function validationFailed(message: string): AppError {
  return new AppError({ domain: "review", kind: "publish_thread_validation_failed", message });
}

export function buildPublishThreadTool(params: {
  readonly phaseRef: OrchestratorPhaseRef;
  readonly session: ReviewPublishSession;
  readonly inventory: FindingInventory;
  readonly policy?: Omit<FindingBatchInput, "source" | "ledger" | "reconciled">;
  readonly evidenceLedgerFor?: (source: FindingSource) => EvidenceLedger;
  readonly initialLedger?: FindingLedger;
  readonly serialize?: AsyncMutex;
  readonly recordPlannedBatch?: (batch: PlannedInlineBatch) => void;
}) {
  let stopReason: PublishStopReason | null = null;
  let publishedBatchCount = 0;
  const { session, inventory } = params;
  let ledger = params.initialLedger ?? createFindingLedger();
  const piTool: PiTool = {
    name: "publish_thread",
    description:
      "Publish the judged findings for the active specialist as one batch. Give a dispositions array covering every candidate still awaiting judgment. An accepted disposition with no matching findings entry publishes the specialist's finding as written, at its suggested severity unless the disposition sets severity with severityRationale, and with the disposition's relation. Use the findings array only for an accepted candidate whose text you change, each with its relation to existing findings. When a findings entry differs from its awaiting candidate in file, lines, or title, including every part of a compound split, set sourceCandidateId to that awaiting candidateId; several split findings may share one sourceCandidateId. An empty findings array is valid. A batch whose findings sit near existing findings without a matching relation fails once with overlap questions to answer.",
    parameters: toToolParameters(publishThreadSchema),
  };

  const createBinding = (bindingPhaseRef: OrchestratorPhaseRef) => {
    let source: SpecialistId | null = null;
    let specialistReport: SpecialistReport | null = null;
    let overlapRoundsUsed = 0;
    let callCount = 0;
    let lastOverlapError: string | null = null;

    const reconcileBatch = (
      submitted: readonly SubmittedFinding[],
      redacted: readonly ReviewFinding[],
      repeated: ReadonlySet<number>,
      overlapRoundsLeft: number,
      batchSource: SpecialistId,
    ): Map<string, ReconcileOutcome> => {
      const accepted = acceptedFromLedger(ledger);
      const scope = findingIdScope(session, batchSource);
      const occurrences = new Map<string, number>();
      const threadBudgetSpent =
        ledger.threadBudgetExhausted ||
        ledger.threadCallCount >= session.cfg.review.maxThreadPublishCalls;
      const outcomes = new Map<string, ReconcileOutcome>();
      const questions: OverlapQuestionReport[] = [];
      const rejected: RejectedRelationReport[] = [];
      for (const [findingIndex, { finding, relation }] of submitted.entries()) {
        if (repeated.has(findingIndex)) continue;
        const key = reconciledFindingKey(redacted[findingIndex] ?? finding);
        const occurrence = occurrences.get(key) ?? 0;
        occurrences.set(key, occurrence + 1);
        const mint = () =>
          scope == null ? mintFindingId() : derivedFindingId([...scope, key, String(occurrence)]);
        const step =
          typeof relation === "string"
            ? { rejected: relation }
            : reconcileObservation({
                observation: finding,
                relation,
                inventory,
                acceptedThisRun: accepted,
                overlapRoundsLeft,
                mint,
              });
        const unanswered =
          !("outcome" in step) ||
          (step.outcome.kind === "summary_only" && step.outcome.reason === "unanswered_overlap");
        if (threadBudgetSpent && unanswered) continue;
        if ("outcome" in step) {
          outcomes.set(key, step.outcome);
        } else if (overlapRoundsLeft <= 0) {
          outcomes.set(key, { kind: "summary_only", id: mint(), reason: "unanswered_overlap" });
        } else if ("question" in step) {
          questions.push({
            findingIndex,
            file: finding.file,
            startLine: finding.startLine,
            endLine: finding.endLine,
            title: finding.title,
            candidates: step.question.candidates,
          });
        } else {
          rejected.push({ findingIndex, title: finding.title, reason: step.rejected });
        }
      }
      if (questions.length > 0 || rejected.length > 0) {
        overlapRoundsUsed += 1;
        const message = [
          "publish_thread published nothing: some findings need a relation answer first.",
          "For each overlap question, set that finding's relation to continues, distinct_from, or uncertain with the listed finding IDs. Fix each rejected relation. Then call publish_thread again with the whole batch. A finding still unanswered on that call lands summary-only.",
          JSON.stringify({ overlapQuestions: questions, rejectedRelations: rejected }, null, 2),
        ].join("\n");
        lastOverlapError = message;
        throw new AppError({
          domain: "review",
          kind: "publish_thread_overlap_unanswered",
          message,
        });
      }
      lastOverlapError = null;
      return outcomes;
    };

    const publish = async (
      submitted: readonly SubmittedFinding[],
      overlapRoundsLeft: number,
      judged: boolean,
      dispositions: readonly JudgmentDisposition[],
      precomputedBoundByKey?: FindingBatchInput["precomputedBoundByKey"],
    ): Promise<PublishThreadToolResult> => {
      if (source == null) {
        throw new AppError({
          domain: "review",
          kind: "publish_thread_source_required",
          message: "Select the active specialist before calling publish_thread",
        });
      }
      const specialist = source;
      const submittedAnchors = submitted.map((entry) =>
        submittedReportAnchors(specialist, specialistReport, entry),
      );
      for (const [index, entry] of submitted.entries()) {
        const ceilingError = coverageGapPublishError({
          specialist,
          reportFindings: specialistReport?.findings ?? [],
          reportAnchors: submittedAnchors[index],
          finding: entry.finding,
        });
        if (ceilingError != null) throw validationFailed(ceilingError);
      }
      const awaiting = awaitingCandidates(specialist, specialistReport, ledger);
      const redacted = redactReviewPayloadSecrets(
        reviewPayloadFromFindings(submitted.map((entry) => entry.finding)),
      ).findings.map((finding, index) => ({
        ...finding,
        severity: cappedFindingSeverity({
          severity: finding.severity,
          testsLens: specialist === "tests",
          anchorPath: finding.file,
          judged,
          coverageGapCeiling: coverageGapCeilingForFinding({
            specialist,
            reportFindings: specialistReport?.findings ?? [],
            reportAnchors: submittedAnchors[index],
            finding,
          }),
        }),
      }));
      const reportAnchorsByIdentity = new Map<string, readonly CoverageGapReportAnchor[]>();
      for (const [index, finding] of redacted.entries()) {
        const anchors = submittedAnchors[index];
        if (anchors != null) {
          reportAnchorsByIdentity.set(candidateFindingId({ specialist, ...finding }), anchors);
        }
      }
      const prepared = submitted.map((entry, index) => ({
        finding: redacted[index] ?? entry.finding,
        relation: entry.relation,
      }));
      const repeated = repeatedInBatch(redacted);
      const outcomes = reconcileBatch(prepared, redacted, repeated, overlapRoundsLeft, specialist);
      const findings = redacted.filter((_, index) => !repeated.has(index));
      let result: FindingBatchResult;
      const batchInput: FindingBatchInput = {
        ...params.policy,
        ...(precomputedBoundByKey != null ? { precomputedBoundByKey } : {}),
        ...(params.evidenceLedgerFor
          ? { evidenceLedger: params.evidenceLedgerFor(specialist) }
          : {}),
        source: specialist,
        ledger,
        reconciled: { inventory, outcomes },
        judged,
        coverageGapCeiling: (finding) =>
          coverageGapCeilingForFinding({
            specialist,
            reportFindings: specialistReport?.findings ?? [],
            reportAnchors: reportAnchorsByIdentity.get(
              candidateFindingId({ specialist, ...finding }),
            ),
            finding,
          }),
      };
      try {
        if (params.recordPlannedBatch != null) {
          const planned = await planFindingBatch(findings, session, batchInput);
          if (planned.kind === "planned") {
            params.recordPlannedBatch(planned.batch);
            result = { kind: "published", delta: planned.delta, reviewId: 0 };
          } else {
            result = planned;
          }
        } else {
          result = await publishFindingBatch(findings, session, batchInput);
        }
      } catch (error) {
        throw toAppError(error, {
          domain: "review",
          kind: "publish_thread_failed",
          context: {
            owner: session.ctx.owner,
            repo: session.ctx.repo,
            pr: session.ctx.prNumber,
            source: specialist,
          },
        });
      }
      if (result.kind !== "stopped") {
        ledger = applyFindingLedgerDelta(ledger, result.delta);
        if (result.kind === "published") publishedBatchCount += 1;
        if (session.agentEvents) {
          const submittedCount = submitted.length;
          const acceptedCount = result.delta.accepted.length + result.delta.reaffirmed.length;
          safeEmitDecisionEvent(session.agentEvents, session.cfg, {
            specialist,
            phase: "judgment",
            submittedCount,
            acceptedCount,
            rejectedCount: Math.max(0, submittedCount - acceptedCount),
            ...severityMovement(specialistReport, findings),
            dispositions: storedDispositions({ specialist, dispositions, awaiting, ledger }),
          });
        }
      } else {
        stopReason = result.reason;
      }
      return result;
    };

    const executor = async (args: Record<string, unknown>): Promise<PublishThreadToolResult> => {
      const gate = assertPhaseToolAllowed(bindingPhaseRef.current, "publish_thread");
      if (!gate.ok) {
        return {
          kind: "wrong_phase",
          code: gate.code,
          phase: gate.phase,
          allowed: gate.allowed,
          error: gate.error,
        };
      }
      const options = {
        toolName: "publish_thread",
        errorTitle: "publish_thread validation failed:",
      };
      const parsed = parseToolInput(publishThreadSchema, args, options);
      if (!parsed.ok) throw validationFailed(parsed.error);
      const checked = parseToolInput(checkedFindingsSchema, args, options);
      if (!checked.ok) throw validationFailed(checked.error);
      const explicit = checked.value.findings.map((finding, index) => {
        const sourceCandidateId = parsed.value.findings[index]?.sourceCandidateId;
        return {
          finding,
          relation: observationRelation(parsed.value.findings[index]?.relation),
          ...(sourceCandidateId != null ? { sourceCandidateId } : {}),
        };
      });
      const normalizedDispositions = parsed.value.dispositions.map((disposition) => {
        if (disposition.verdict !== "accepted") return disposition;
        const { relation, ...rest } = disposition;
        return {
          ...rest,
          ...(relation != null ? { relation: observationRelation(relation) } : {}),
        };
      });

      let precomputedBoundByKey: FindingBatchInput["precomputedBoundByKey"];
      const preSource = source;
      const preReport = specialistReport;
      if (
        preSource != null &&
        params.policy?.repoPolicy?.kind === "ok" &&
        params.policy.boundPolicyJudge != null
      ) {
        const preHydrated = hydrateAcceptedCandidates({
          specialist: preSource,
          report: preReport,
          explicitFindings: explicit,
          dispositions: normalizedDispositions,
        });
        const preSubmitted = preHydrated.ok ? preHydrated.submitted : [];
        const preAnchors = preSubmitted.map((entry) =>
          submittedReportAnchors(preSource, preReport, entry),
        );
        if (
          preHydrated.ok &&
          preHydrated.submitted.length > 0 &&
          dispositionMismatch({
            specialist: preSource,
            report: preReport,
            ledger,
            findings: preHydrated.submitted,
            dispositions: parsed.value.dispositions,
          }) == null &&
          preHydrated.submitted.every(
            (entry, index) =>
              coverageGapPublishError({
                specialist: preSource,
                reportFindings: preReport?.findings ?? [],
                reportAnchors: preAnchors[index],
                finding: entry.finding,
              }) == null,
          )
        ) {
          const preRedacted = redactReviewPayloadSecrets(
            reviewPayloadFromFindings(preHydrated.submitted.map((entry) => entry.finding)),
          ).findings.map((finding, index) => ({
            ...finding,
            severity: cappedFindingSeverity({
              severity: finding.severity,
              testsLens: preSource === "tests",
              anchorPath: finding.file,
              judged: true,
              coverageGapCeiling: coverageGapCeilingForFinding({
                specialist: preSource,
                reportFindings: preReport?.findings ?? [],
                reportAnchors: preAnchors[index],
                finding,
              }),
            }),
          }));
          const preRepeated = repeatedInBatch(preRedacted);
          const candidateInline = preRedacted.filter(
            (finding, index) =>
              !preRepeated.has(index) && Boolean(session.cachedDiffIndex?.files.has(finding.file)),
          );
          if (candidateInline.length > 0) {
            const precomputed = await resolveBoundPolicyFootersWithStatus({
              policy: params.policy.repoPolicy,
              findings: candidateInline,
              judge: params.policy.boundPolicyJudge,
              evidenceLedger: params.evidenceLedgerFor?.(preSource),
              isPathInCheckout: params.policy.isPathInCheckout,
              readCheckoutFile: params.policy.readCheckoutFile,
            });
            if (precomputed.ok) {
              precomputedBoundByKey = {
                judgedKeys: new Set(candidateInline.map(reviewFindingPlacementKey)),
                boundByKey: precomputed.boundByKey,
              };
            }
          }
        }
      }

      const run = async () => {
        if (source == null) {
          throw new AppError({
            domain: "review",
            kind: "publish_thread_source_required",
            message: "Select the active specialist before calling publish_thread",
          });
        }
        const hydrated = hydrateAcceptedCandidates({
          specialist: source,
          report: specialistReport,
          explicitFindings: explicit,
          dispositions: normalizedDispositions,
        });
        if (!hydrated.ok) throw validationFailed(hydrated.error);
        const mismatch = dispositionMismatch({
          specialist: source,
          report: specialistReport,
          ledger,
          findings: hydrated.submitted,
          dispositions: parsed.value.dispositions,
        });
        if (mismatch != null) throw validationFailed(mismatch);
        const result = await publish(
          hydrated.submitted,
          Math.max(0, MAX_OVERLAP_ROUNDS - overlapRoundsUsed),
          true,
          parsed.value.dispositions,
          precomputedBoundByKey,
        );
        if (result.kind !== "stopped" && result.kind !== "wrong_phase") callCount += 1;
        return result;
      };
      return params.serialize ? params.serialize.run(run) : run();
    };

    return {
      piTool,
      executor,
      setSource: (nextSource: SpecialistId) => {
        source = nextSource;
        overlapRoundsUsed = 0;
        specialistReport = null;
        lastOverlapError = null;
      },
      setReport: (report: SpecialistReport) => {
        specialistReport = report;
      },
      getCallCount: () => callCount,
      getLastOverlapError: () => lastOverlapError,
    };
  };

  const primary = createBinding(params.phaseRef);
  return {
    ...primary,
    getLedger: () => ledger,
    getPublishedBatchCount: () => publishedBatchCount,
    getStopReason: () => stopReason,
    bindSession: createBinding,
  };
}

export type PublishThreadSessionBinding = {
  readonly setSource: (source: SpecialistId) => void;
  readonly setReport: (report: SpecialistReport) => void;
  readonly getCallCount: () => number;
  readonly getLastOverlapError: () => string | null;
};

export type JudgmentLane = {
  readonly kind: "primary" | "dedicated";
  readonly session: PiSession;
  readonly phaseRef: OrchestratorPhaseRef;
  readonly publishThread: PublishThreadSessionBinding;
  readonly declareDuplicate: AgentRunnerToolExecutor;
  bootstrapPending: boolean;
};

export function createJudgmentLanePool(params: {
  readonly primary: JudgmentLane | null;
  readonly maxLanes: number;
  readonly createDedicated: () => Promise<JudgmentLane | null>;
  readonly onDedicatedCreated?: () => void;
}) {
  const dedicated: JudgmentLane[] = [];
  const busy = new Set<JudgmentLane>();
  const waiters: ((lane: JudgmentLane | null) => void)[] = [];
  const inflight = new Set<Promise<JudgmentLane | null>>();
  const disposed = new Set<PiSession>();
  let creating = 0;
  let stopped = false;

  const laneTotal = () => (params.primary != null ? 1 : 0) + dedicated.length + creating;
  const takeIdle = (): JudgmentLane | null => {
    if (stopped) return null;
    for (const lane of params.primary ? [params.primary, ...dedicated] : dedicated) {
      if (!busy.has(lane)) {
        busy.add(lane);
        return lane;
      }
    }
    return null;
  };
  const hasFutureLane = () =>
    (params.primary != null && busy.has(params.primary)) ||
    dedicated.some((lane) => busy.has(lane)) ||
    creating > 0;
  const failWaiters = () => {
    for (const waiter of waiters.splice(0)) waiter(null);
  };
  const enqueue = () =>
    new Promise<JudgmentLane | null>((resolve) => {
      waiters.push(resolve);
    });
  const registerDedicated = (lane: JudgmentLane) => {
    if (!dedicated.includes(lane)) dedicated.push(lane);
  };

  return {
    acquire(): Promise<JudgmentLane | null> {
      const idle = takeIdle();
      if (idle) return Promise.resolve(idle);
      if (stopped) return Promise.resolve(null);
      if (laneTotal() < params.maxLanes) {
        creating += 1;
        params.onDedicatedCreated?.();
        const creation = params.createDedicated().then(
          (lane) => lane,
          () => null,
        );
        inflight.add(creation);
        void creation.finally(() => inflight.delete(creation));
        return creation.then((lane) => {
          creating -= 1;
          if (stopped) {
            if (lane) {
              registerDedicated(lane);
              void lane.session.abort().catch(() => undefined);
            }
            failWaiters();
            return null;
          }
          if (lane) {
            registerDedicated(lane);
            busy.add(lane);
            return lane;
          }
          const fallback = takeIdle();
          if (fallback) return fallback;
          if (hasFutureLane()) return enqueue();
          failWaiters();
          return null;
        });
      }
      return enqueue();
    },
    release(lane: JudgmentLane) {
      if (stopped) {
        busy.delete(lane);
        return;
      }
      const waiter = waiters.shift();
      if (waiter) {
        busy.add(lane);
        waiter(lane);
        return;
      }
      busy.delete(lane);
    },
    async abortAll(returnByMs: number) {
      stopped = true;
      failWaiters();
      const sessions = new Set<PiSession>(dedicated.map((lane) => lane.session));
      await Promise.all(
        [...inflight].map(async (creation) => {
          const settled = await settleBefore(creation, returnByMs);
          if (settled.kind === "settled" && settled.value) {
            registerDedicated(settled.value);
            sessions.add(settled.value.session);
            return;
          }
          void creation.then((lane) => {
            if (!lane) return;
            registerDedicated(lane);
            void lane.session.abort().catch(() => undefined);
          });
        }),
      );
      await Promise.all(
        [...sessions].map(async (session) => {
          const aborting = session.abort().catch(() => undefined);
          await settleBefore(aborting, returnByMs);
          void aborting.catch(() => undefined);
        }),
      );
    },
    async disposeAll() {
      stopped = true;
      failWaiters();
      for (const lane of dedicated) {
        if (disposed.has(lane.session)) continue;
        disposed.add(lane.session);
        await lane.session.dispose().catch(() => undefined);
      }
    },
  };
}
