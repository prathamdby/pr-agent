import type { ReviewQueuePosition } from "../../agentWork/workItemStateRepository.ts";
import { errorMessage } from "../../errors/appError.ts";
import {
  classifiedFailureLogFields,
  type ClassifiedFailure,
} from "../../errors/classifiedFailure.ts";
import { logWarn } from "../../evlog.ts";
import {
  escapeCodeFence,
  escapeTableHtml,
  escapeTablePlainCell,
  renderGitHubAlert,
  renderKeyValueTable,
  renderTableCode,
  renderTableEm,
  renderTableLink,
  renderTableLocationMeta,
  renderTableStrong,
} from "../../github/markdownFormat.ts";
import { wrapUntrustedBlock } from "../../prompts/shared.ts";
import type { CachedPrDiffIndex } from "../../prWorkspace/reviewDiffIndex.ts";
import {
  AGENT_FIX_PROMPT_ACCORDION_SUMMARY,
  AGENT_FIX_PROMPT_PREAMBLE,
  LABEL_CATEGORY_PREFIX,
  LABEL_REVIEW_SIZE_PREFIX,
  LABEL_SECURITY_CONCERN,
  LIGHTWEIGHT_REVIEW_COMPLETION_HINT,
  LIGHTWEIGHT_REVIEW_COMPLETION_LEAD,
  LIGHTWEIGHT_REVIEW_COMPLETION_REASON,
  REVIEW_AWAITING_APPROVAL_NOTE,
  REVIEW_AWAITING_MAINTAINER_APPROVAL_NOTE,
  REVIEW_FAILURE_ALERT,
  REVIEW_FINDING_FOOTNOTE_INLINE,
  REVIEW_FINDING_FOOTNOTE_SUMMARY,
  REVIEW_FINDING_FOOTNOTE_SUMMARY_P3,
  REVIEW_FINDINGS_NONE,
  REVIEW_OVERVIEW_ALERT,
  REVIEW_PROGRESS_NOTE,
  REVIEW_PROGRESS_QUEUE_LABEL,
  REVIEW_PROGRESS_QUEUED_NOTE,
  REVIEW_PROGRESS_SOURCE_AUTO,
  REVIEW_PROGRESS_SOURCE_SLASH,
  REVIEW_SIZES,
  REVIEW_SUMMARY_BODY_MAX_CHARS,
  REVIEW_SUMMARY_COMPACTION_NOTE,
  REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX,
  reviewProgressCancelledNote,
  type AnyReviewLens,
  type Config,
  type ReviewCancelAttribution,
} from "../../settings/index.ts";
import {
  formatCiSummaryPlainText,
  formatReviewActionLineCiStatus,
  renderCiSummaryCell,
  renderReviewActionLineCiStatus,
  shouldIncludeCiInAgentFixPrompt,
  shouldRenderCiSummaryRow,
  type CiSummary,
} from "../ci.ts";
import {
  findingSeverityLabel,
  largestFittingBody,
  renderCarriedFindingCell,
  renderFindingsSection,
  renderResolvedThisRun,
  truncateWithEllipsis,
  type FindingView,
  type FindingViewRow,
} from "../findingLifecycle.ts";
import {
  renderFindingMarker,
  renderFindingRowMarker,
  type FindingId,
  type FindingRowMarker,
  type InventoryFinding,
} from "../findingMarker.ts";
import { compareReviewFindingsBySeverityFileLine } from "../findingPipeline.ts";
import {
  SPECIALIST_IDS,
  type FindingSource,
  type ReconRunPhase,
  type SpecialistId,
  type SpecialistRunPhase,
} from "../orchestrator/orchestratorTypes.ts";
import { reviewFindingPlacementKey, type InlinePlacement } from "../placement.ts";
import {
  createReviewSummaryComment,
  type SummaryCommentCoordination,
} from "../publish/reviewPublish.ts";
import {
  FINDING_INVENTORY_UNAVAILABLE_NOTE,
  REVIEW_FINDING_CATEGORIES,
  REVIEW_SUMMARY_SENTINEL,
  STATUS_DONE,
  STATUS_FAILED,
  STATUS_NO_FINDINGS,
  STATUS_NOT_JUDGED,
  STATUS_RUNNING,
  STATUS_SKIPPED,
  STATUS_WAITING,
  statusFindings,
  type ReviewFinding,
  type ReviewFindingCategory,
  type ReviewPayload,
  type ReviewPublishContext,
  type WorkSource,
} from "../reviewSchema.ts";
import type { ReviewRunSetup } from "./reviewRunSetup.ts";

export { formatReviewActionLineCiStatus };

const PROGRESS_REVISION_RE =
  /<!--\s*pr-agent:progress-revision(?:\s+workItemId=([^\s]+)\s+value=|\s+)(\d+)\s*-->/;

export function renderProgressRevisionComment(revision: number, workItemId?: string): string {
  return workItemId == null
    ? `<!-- pr-agent:progress-revision ${revision} -->`
    : `<!-- pr-agent:progress-revision workItemId=${encodeURIComponent(workItemId)} value=${revision} -->`;
}

export function withProgressRevisionComment(
  body: string,
  revision: number,
  workItemId?: string,
): string {
  const withoutRevision = body.replace(PROGRESS_REVISION_RE, "").trimEnd();
  return `${withoutRevision}\n${renderProgressRevisionComment(revision, workItemId)}`;
}

export function parseProgressRevisionState(
  body: string,
): { readonly revision: number; readonly workItemId?: string } | null {
  const match = PROGRESS_REVISION_RE.exec(body);
  if (!match?.[2]) return null;
  const revision = Number(match[2]);
  if (!Number.isSafeInteger(revision)) return null;
  if (match[1] == null) return { revision };
  try {
    return { revision, workItemId: decodeURIComponent(match[1]) };
  } catch {
    return null;
  }
}

const REVIEW_META_RE =
  /<!--\s*pr-agent:review-meta\s+headSha=([^\s]+)\s+lens=([^\s]+)\s+stale=(true|false)\s*-->/;

export type ParsedReviewMeta = {
  readonly headSha: string;
  readonly lens: string;
  readonly stale: boolean;
};

export function parseReviewMetaFromCommentBody(body: string): ParsedReviewMeta | null {
  const match = body.match(REVIEW_META_RE);
  if (match == null) return null;
  return {
    headSha: match[1] ?? "",
    lens: match[2] ?? "",
    stale: match[3] === "true",
  };
}

export type ReviewRunFooterMeta = {
  readonly durationMs: number;
  readonly model: string;
};

const FOOTER_SEP = " ⋅ ";

export function formatReviewDuration(durationMs: number): string {
  const totalSeconds = Number.isFinite(durationMs) ? Math.max(0, Math.floor(durationMs / 1000)) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

export function resolveReviewWallClockMs(params: {
  readonly stubPostedAtMs?: number | null | undefined;
  readonly metricsStartedAtMs: number | null | undefined;
  readonly endedAtMs: number;
}): number {
  const endedAtMs = Number.isFinite(params.endedAtMs) ? params.endedAtMs : 0;
  const startedAtMs =
    typeof params.metricsStartedAtMs === "number" && Number.isFinite(params.metricsStartedAtMs)
      ? params.metricsStartedAtMs
      : endedAtMs;
  return Math.max(0, endedAtMs - startedAtMs);
}

export function normalizeGitHeadSha(headSha: string): string | null {
  const normalized = headSha.trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(normalized) ? normalized : null;
}

export function shortHeadSha(headSha: string): string {
  return normalizeGitHeadSha(headSha)?.slice(0, 7) ?? "unknown";
}

export function renderReviewRunFooter(params: {
  readonly headSha: string;
  readonly durationMs: number;
  readonly model: string;
}): string {
  const parts = [
    shortHeadSha(params.headSha),
    "general",
    formatReviewDuration(params.durationMs),
    params.model.trim() || "unknown",
  ].map((part) => escapeTableHtml(part));
  return `<sub>${parts.join(FOOTER_SEP)}</sub>`;
}

const LEGACY_REVIEW_EFFORT_LABEL = /^Review effort [1-5]\/5$/;

export function dominantReviewCategory(
  findings: readonly ReviewFinding[],
): ReviewFindingCategory | undefined {
  const counts = new Map<ReviewFindingCategory, number>();
  for (const finding of findings) {
    if (finding.category == null) continue;
    counts.set(finding.category, (counts.get(finding.category) ?? 0) + 1);
  }
  let best: ReviewFindingCategory | undefined;
  let bestCount = 0;
  for (const category of REVIEW_FINDING_CATEGORIES) {
    const count = counts.get(category) ?? 0;
    if (count > bestCount) {
      bestCount = count;
      best = category;
    }
  }
  return bestCount > 0 ? best : undefined;
}

function categoryLabelForPayload(payload: ReviewPayload): string | undefined {
  const category = dominantReviewCategory(payload.findings);
  return category == null ? undefined : `${LABEL_CATEGORY_PREFIX}${category}`;
}

export function hasManagedCategoryLabel(currentLabels: readonly string[]): boolean {
  return currentLabels.some((label) => label.startsWith(LABEL_CATEGORY_PREFIX));
}

export function reviewSizeLabel(payload: ReviewPayload): string {
  return `${LABEL_REVIEW_SIZE_PREFIX}${payload.size}`;
}

function hasSecurityCategory(payload: ReviewPayload): boolean {
  return payload.findings.some((finding) => finding.category === "security");
}

export function labelsAlreadySynced(
  currentLabels: string[],
  payload: ReviewPayload,
  opts: { size: boolean; security: boolean; category: boolean },
): boolean {
  if (opts.size) {
    const sizeLabel = reviewSizeLabel(payload);
    const currentSizeLabels = currentLabels.filter((label) =>
      label.startsWith(LABEL_REVIEW_SIZE_PREFIX),
    );
    if (currentSizeLabels.length !== 1 || currentSizeLabels[0] !== sizeLabel) return false;
  }
  if (
    opts.security &&
    currentLabels.includes(LABEL_SECURITY_CONCERN) !== hasSecurityCategory(payload)
  ) {
    return false;
  }
  if (
    opts.category &&
    currentLabels.find((label) => label.startsWith(LABEL_CATEGORY_PREFIX)) !==
      categoryLabelForPayload(payload)
  ) {
    return false;
  }
  return true;
}

export function reviewLabelsFromPayload(
  payload: ReviewPayload,
  opts: { size: boolean; security: boolean; category: boolean },
): string[] {
  const labels: string[] = [];
  if (opts.size) labels.push(reviewSizeLabel(payload));
  if (opts.security && hasSecurityCategory(payload)) labels.push(LABEL_SECURITY_CONCERN);
  if (opts.category) {
    const categoryLabel = categoryLabelForPayload(payload);
    if (categoryLabel != null) labels.push(categoryLabel);
  }
  return labels;
}

export function syncReviewLabels(currentLabels: string[], nextManaged: string[]): string[] {
  const preserved = currentLabels.filter(
    (name) =>
      !REVIEW_SIZES.some((size) => name === `${LABEL_REVIEW_SIZE_PREFIX}${size}`) &&
      !LEGACY_REVIEW_EFFORT_LABEL.test(name) &&
      name !== LABEL_SECURITY_CONCERN &&
      !name.startsWith(LABEL_CATEGORY_PREFIX),
  );
  return [...preserved, ...nextManaged];
}

type ProgressRoster = {
  readonly recon: ReconRunPhase;
  readonly specialists: Readonly<Record<SpecialistId, SpecialistRunPhase>>;
};

export type SpecialistTickState =
  | ({ readonly kind: "specialists" } & ProgressRoster)
  | ({
      readonly kind: "terminal";
      readonly reason: "superseded" | "stale_head" | "host_abort";
    } & ProgressRoster);

const SPECIALIST_LABELS: Record<SpecialistId, string> = {
  correctness: "Correctness",
  security: "Security",
  quality: "Quality",
  tests: "Tests",
};

function renderReconPhase(phase: ReconRunPhase): string {
  switch (phase) {
    case "running":
      return STATUS_RUNNING;
    case "done":
      return STATUS_DONE;
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

function renderSpecialistPhase(state: SpecialistRunPhase): string {
  switch (state.phase) {
    case "waiting":
      return STATUS_WAITING;
    case "running":
      return STATUS_RUNNING;
    case "done":
      return statusFindings(state.findingsAccepted);
    case "no_findings":
      return STATUS_NO_FINDINGS;
    case "failed":
      return STATUS_FAILED;
    case "unjudged":
      return STATUS_NOT_JUDGED;
    case "skipped":
      return STATUS_SKIPPED;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export function initialProgressTickState(): Extract<SpecialistTickState, { kind: "specialists" }> {
  return {
    kind: "specialists",
    recon: "running",
    specialists: {
      correctness: { phase: "waiting" },
      security: { phase: "waiting" },
      quality: { phase: "waiting" },
      tests: { phase: "waiting" },
    },
  };
}

export function formatReviewQueuePosition(position: ReviewQueuePosition): string {
  return `#${position.position} of ${position.total}`;
}

function terminalProgressNote(
  reason: "superseded" | "stale_head" | "host_abort",
  source: WorkSource,
): string {
  switch (reason) {
    case "stale_head":
      return "Superseded. Rescheduled for new head.";
    case "superseded":
      return source === "slash"
        ? "Superseded. Rescheduled for new head."
        : "Superseded by a newer pull request update.";
    case "host_abort":
      return "Stopped. The host aborted this run.";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

export function renderReviewCancelledNotice(params: {
  attribution: ReviewCancelAttribution;
  progressRevision?: number;
  progressWorkItemId?: string;
}): string {
  const parts = [
    REVIEW_SUMMARY_SENTINEL,
    "",
    renderGitHubAlert(REVIEW_FAILURE_ALERT, reviewProgressCancelledNote(params.attribution)),
  ];
  if (params.progressRevision != null || params.progressWorkItemId != null) {
    parts.push(
      "",
      renderProgressRevisionComment(params.progressRevision ?? 0, params.progressWorkItemId),
    );
  }
  return parts.join("\n");
}

export function renderReviewProgressComment(params: {
  mode: AnyReviewLens;
  headSha: string;
  source: WorkSource;
  ciSummary?: CiSummary | null;
  ciVersion?: number;
  tickState?: SpecialistTickState;
  queuePosition?: ReviewQueuePosition | null;
  progressRevision?: number;
  progressWorkItemId?: string;
}): string {
  const sourceLabel =
    params.source === "auto" ? REVIEW_PROGRESS_SOURCE_AUTO : REVIEW_PROGRESS_SOURCE_SLASH;
  const tableRows: Array<[string, string]> = [
    [renderTableStrong("Head"), renderTableCode(params.headSha)],
    [renderTableStrong("Source"), escapeTableHtml(sourceLabel)],
  ];
  if (params.tickState == null && params.queuePosition != null) {
    tableRows.push([
      renderTableStrong(REVIEW_PROGRESS_QUEUE_LABEL),
      escapeTableHtml(formatReviewQueuePosition(params.queuePosition)),
    ]);
  }
  if (shouldRenderCiSummaryRow(params.ciSummary)) {
    tableRows.push([
      renderTableStrong("CI"),
      renderCiSummaryCell(params.ciSummary, params.headSha, params.ciVersion),
    ]);
  }
  if (params.tickState != null) {
    tableRows.push([
      renderTableStrong("Recon"),
      escapeTableHtml(renderReconPhase(params.tickState.recon)),
    ]);
    for (const specialist of SPECIALIST_IDS) {
      tableRows.push([
        renderTableStrong(SPECIALIST_LABELS[specialist]),
        escapeTableHtml(renderSpecialistPhase(params.tickState.specialists[specialist])),
      ]);
    }
  }
  const progressNote =
    params.tickState == null
      ? REVIEW_PROGRESS_QUEUED_NOTE
      : params.tickState.kind === "terminal"
        ? terminalProgressNote(params.tickState.reason, params.source)
        : REVIEW_PROGRESS_NOTE;
  return [
    REVIEW_SUMMARY_SENTINEL,
    "",
    renderGitHubAlert(REVIEW_OVERVIEW_ALERT, progressNote),
    "",
    renderKeyValueTable(tableRows),
    "",
    renderStaleReviewMetadataComment({
      headSha: params.headSha,
      mode: params.mode,
      stale: params.tickState?.kind === "terminal" && params.tickState.reason === "stale_head",
    }),
    renderProgressRevisionComment(params.progressRevision ?? 0, params.progressWorkItemId),
  ].join("\n");
}

export function renderReviewFailureNotice(params: {
  mode: AnyReviewLens;
  retryCommand: string;
  note?: string;
  findingsSection?: string;
}): string {
  return [
    REVIEW_SUMMARY_SENTINEL,
    "",
    renderGitHubAlert(
      REVIEW_FAILURE_ALERT,
      params.note ?? `Review did not finish. Run \`${params.retryCommand}\` to try again.`,
    ),
    ...(params.findingsSection != null && params.findingsSection.length > 0
      ? ["", params.findingsSection]
      : []),
  ].join("\n");
}

export function renderReviewAwaitingApprovalNotice(maintainerOnly = false): string {
  return [
    REVIEW_SUMMARY_SENTINEL,
    "",
    renderGitHubAlert(
      REVIEW_OVERVIEW_ALERT,
      maintainerOnly ? REVIEW_AWAITING_MAINTAINER_APPROVAL_NOTE : REVIEW_AWAITING_APPROVAL_NOTE,
    ),
  ].join("\n");
}

export function renderFailureNoticeWithFindings(
  mode: AnyReviewLens,
  findingView: FindingView,
  reservedChars = 0,
  note?: string,
): string {
  const notice = { mode, retryCommand: "/review", ...(note !== undefined ? { note } : {}) };
  const blankLine = "\n\n";
  const budget =
    REVIEW_SUMMARY_BODY_MAX_CHARS -
    renderReviewFailureNotice(notice).length -
    blankLine.length -
    reservedChars;
  return renderReviewFailureNotice({
    ...notice,
    findingsSection: renderFindingsSection(findingView, budget),
  });
}

export async function publishReviewRunFailureNotice(params: {
  readonly cfg: Config;
  readonly setup: Pick<ReviewRunSetup, "prSurface">;
  readonly summaryCoordination?: SummaryCommentCoordination;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly reviewMode: AnyReviewLens;
  readonly publishAttempts: number;
  readonly lastFailure?: ClassifiedFailure;
  readonly findingView: FindingView;
}) {
  logWarn("agent_publish_fallback", {
    mode: params.reviewMode,
    publishAttempts: params.publishAttempts,
    ...(params.lastFailure != null ? classifiedFailureLogFields(params.lastFailure) : {}),
  });
  try {
    await createReviewSummaryComment({
      prSurface: params.setup.prSurface,
      reviewLens: params.reviewMode,
      coordination: params.summaryCoordination,
    }).conclude({ body: renderFailureNoticeWithFindings(params.reviewMode, params.findingView) });
  } catch (error) {
    logWarn("review_publish_fallback_comment_failed", {
      mode: params.reviewMode,
      owner: params.owner,
      repo: params.repo,
      pr: params.prNumber,
      message: errorMessage(error),
    });
  }
}

export type RenderContext = ReviewPublishContext;

export type SummaryPlacement = InlinePlacement & { readonly findingRow?: FindingRowMarker };

const DURABLE_ROW_TITLE_MAX_CHARS = 80;
const HTML_COMMENT_DASH_RE = /--/g;
const HTML_COMMENT_CLOSE_RE = />/g;
export const CONTROL_MARKER_OPEN_RE = /<!--/gi;

export function neutralizeControlMarkers(text: string): string {
  return text.replace(CONTROL_MARKER_OPEN_RE, "&lt;!--");
}

function blobLineUrl(ctx: RenderContext, file: string, startLine: number, endLine: number): string {
  const lineAnchor = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  return `https://github.com/${ctx.owner}/${ctx.repo}/blob/${ctx.headSha}/${file}#${lineAnchor}`;
}

export function renderLightweightReviewCompletion(
  footer: { readonly headSha: string } & ReviewRunFooterMeta,
  options?: {
    readonly ciSummary?: CiSummary | null;
    readonly ciVersion?: number;
    readonly findingsSection?: string;
  },
): string {
  const tableRows: Array<[string, string]> = [
    [renderTableStrong("Review"), escapeTableHtml("Skipped")],
    [renderTableStrong("Reason"), escapeTablePlainCell(LIGHTWEIGHT_REVIEW_COMPLETION_REASON)],
    [renderTableStrong("Next step"), escapeTablePlainCell(LIGHTWEIGHT_REVIEW_COMPLETION_HINT)],
  ];
  const ciSummary = options?.ciSummary;
  if (shouldRenderCiSummaryRow(ciSummary)) {
    tableRows.push([
      renderTableStrong("CI"),
      renderCiSummaryCell(ciSummary, footer.headSha, options?.ciVersion),
    ]);
  }
  const rows: string[] = [
    REVIEW_SUMMARY_SENTINEL,
    "",
    renderGitHubAlert(REVIEW_OVERVIEW_ALERT, LIGHTWEIGHT_REVIEW_COMPLETION_LEAD),
    "",
    renderKeyValueTable(tableRows),
    "",
  ];
  if (options?.findingsSection != null && options.findingsSection.length > 0) {
    rows.push(options.findingsSection, "");
  }
  rows.push(
    renderStaleReviewMetadataComment({ headSha: footer.headSha, mode: "review", stale: false }),
    renderReviewRunFooter({
      headSha: footer.headSha,
      durationMs: footer.durationMs,
      model: footer.model,
    }),
  );
  return rows.join("\n").trimEnd();
}

function escapeHtmlCommentAttr(value: string): string {
  return value.replace(HTML_COMMENT_DASH_RE, "-&#45;").replace(HTML_COMMENT_CLOSE_RE, "&gt;");
}

export function renderStaleReviewMetadataComment(params: {
  headSha: string;
  mode: AnyReviewLens;
  stale: boolean;
}): string {
  const headSha = normalizeGitHeadSha(params.headSha) ?? "invalid";
  const lens = escapeHtmlCommentAttr(params.mode);
  const staleValue = params.stale ? "true" : "false";
  return `<!-- pr-agent:review-meta headSha=${headSha} lens=${lens} stale=${staleValue} -->`;
}

function formatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
}

function renderFindingFixBlock(finding: ReviewFinding, opts: { inlinePosted: boolean }): string {
  const location = `@${neutralizeControlMarkers(finding.file)} ${formatLineRange(finding.startLine, finding.endLine)}`;
  const lines = [
    `[${finding.severity}] ${location}`,
    finding.fixPrompt ? neutralizeControlMarkers(escapeCodeFence(finding.fixPrompt)) : "",
    ...(!opts.inlinePosted ? ["[inline thread omitted — summary only]"] : []),
  ];
  return lines.join("\n");
}

function renderSingleFindingAgentFixPrompt(finding: ReviewFinding, ctx: RenderContext): string {
  return [
    AGENT_FIX_PROMPT_PREAMBLE,
    "",
    `Repository: ${ctx.owner}/${ctx.repo}`,
    `Pull request: #${ctx.prNumber}`,
    `Head SHA: ${ctx.headSha}`,
    "",
    renderFindingFixBlock(finding, { inlinePosted: true }),
  ].join("\n");
}

function renderSummaryOnlyFixAccordion(
  severity: ReviewFinding["severity"],
  title: string,
  fixPrompt: string,
): string[] {
  return [
    "<details>",
    `<summary>Prompt to fix — ${severity} · ${escapeTableHtml(title)}</summary>`,
    "",
    "```",
    neutralizeControlMarkers(escapeCodeFence(fixPrompt)),
    "```",
    "",
    "</details>",
  ];
}

type FindingTableFields = {
  title: string;
  detail: string;
  fixPrompt?: string;
};

type SummaryRenderOptions = {
  compact: boolean;
  minimalDurableRows?: boolean;
  includeSummaryAccordions: boolean;
  includeAgentFixAccordion: boolean;
  compactionNote?: boolean;
  findingRowLimit?: number;
  durableRowLimit?: number;
  omittedFindingCount?: number;
};

function renderMinimalDurableRowCellHtml(
  placement: SummaryPlacement,
  row: FindingRowMarker,
  ctx: RenderContext,
): string {
  const f = placement.finding;
  return `${renderTableLink(
    truncateWithEllipsis(f.title, DURABLE_ROW_TITLE_MAX_CHARS),
    blobLineUrl(ctx, f.file, f.startLine, f.endLine),
  )}<br>${renderTableLocationMeta("Summary only", f.file, formatLineRange(f.startLine, f.endLine))}${renderFindingRowMarker(row)}`;
}

function renderFindingTableCellHtml(
  placement: SummaryPlacement,
  ctx: RenderContext,
  findingFields: FindingTableFields,
  compact: boolean,
): string {
  const f = placement.finding;
  const link =
    placement.inlinePosted && placement.inlineCommentUrl
      ? placement.inlineCommentUrl
      : blobLineUrl(ctx, f.file, f.startLine, f.endLine);
  const marker = placement.inlinePosted ? "On the diff" : "Summary only";
  const parts = [
    renderTableLink(findingFields.title, link),
    renderTableLocationMeta(marker, f.file, formatLineRange(f.startLine, f.endLine)),
  ];
  if (!placement.inlinePosted && !compact) parts.push(escapeTablePlainCell(findingFields.detail));
  const summaryFootnote =
    f.severity === "P3" ? REVIEW_FINDING_FOOTNOTE_SUMMARY_P3 : REVIEW_FINDING_FOOTNOTE_SUMMARY;
  parts.push(
    renderTableEm(placement.inlinePosted ? REVIEW_FINDING_FOOTNOTE_INLINE : summaryFootnote),
  );
  const rowMarker = placement.findingRow ? renderFindingRowMarker(placement.findingRow) : "";
  return `${parts.join("<br>")}${rowMarker}`;
}

function renderSeverityLabel(finding: ReviewFinding): string {
  return finding.confidence == null
    ? finding.severity
    : `${finding.severity} · c${finding.confidence}`;
}

function renderSuggestedCodeBlock(finding: ReviewFinding): string[] {
  if (finding.suggestedCode == null || finding.startLine !== finding.endLine) return [];
  const escapedCode = neutralizeControlMarkers(escapeCodeFence(finding.suggestedCode));
  if (escapedCode !== finding.suggestedCode) return [];
  return ["", "```suggestion", escapedCode, "```"];
}

function renderBoundPolicyFooter(boundPaths: readonly string[]): string[] {
  if (boundPaths.length === 0) return [];
  return ["", ...boundPaths.map((path) => `<sub>Bound · ${escapeTableHtml(path)}</sub>`)];
}

export function renderInlineThreadBody(
  finding: ReviewFinding,
  ctx: RenderContext,
  identity: {
    readonly id: FindingId;
    readonly lens: FindingSource;
    readonly reopens?: FindingId;
    readonly relatedLinks?: readonly string[];
  },
  boundPaths: readonly string[] = [],
): string {
  const relatedLinks = identity.relatedLinks ?? [];
  const lines = [
    `**${finding.severity}** · **${finding.title}**`,
    "",
    `\`${finding.file}\` · ${formatLineRange(finding.startLine, finding.endLine)}`,
    "",
    finding.detail,
    ...renderSuggestedCodeBlock(finding),
    "",
    "<details>",
    "<summary>Prompt to fix</summary>",
    "",
    "```",
    renderSingleFindingAgentFixPrompt(finding, ctx),
    "```",
    "",
    "</details>",
    ...renderBoundPolicyFooter(boundPaths),
    ...(relatedLinks.length > 0
      ? ["", `Possibly related: ${relatedLinks.map((url) => `[thread](${url})`).join(", ")}`]
      : []),
  ];
  return [
    neutralizeControlMarkers(lines.join("\n")),
    "",
    renderFindingMarker({
      id: identity.id,
      lens: identity.lens,
      severity: finding.severity,
      ...(identity.reopens != null ? { reopens: identity.reopens } : {}),
    }),
  ].join("\n");
}

export function renderAgentFixPrompt(
  payload: ReviewPayload,
  ctx: RenderContext,
  placements: readonly InlinePlacement[],
  ciSummary?: CiSummary | null,
): string {
  const placementByKey = new Map(
    placements.map((placement) => [reviewFindingPlacementKey(placement.finding), placement]),
  );
  const sorted = [...payload.findings].toSorted(compareReviewFindingsBySeverityFileLine);
  const blocks = sorted.map((f) => {
    const placement = placementByKey.get(reviewFindingPlacementKey(f));
    return renderFindingFixBlock(f, { inlinePosted: placement?.inlinePosted ?? false });
  });
  const lines = [
    AGENT_FIX_PROMPT_PREAMBLE,
    "",
    `Repository: ${ctx.owner}/${ctx.repo}`,
    `Pull request: #${ctx.prNumber}`,
    `Head SHA: ${ctx.headSha}`,
    "",
    "Findings:",
    "",
    blocks.join("\n\n"),
  ];
  if (payload.followUps.length > 0) {
    lines.push(
      "",
      "Follow-ups:",
      "",
      payload.followUps
        .map((item, index) => `${index + 1}. ${neutralizeControlMarkers(escapeCodeFence(item))}`)
        .join("\n"),
    );
  }
  if (shouldIncludeCiInAgentFixPrompt(ciSummary)) {
    lines.push(
      "",
      neutralizeControlMarkers(
        escapeCodeFence(wrapUntrustedBlock("ci_summary", formatCiSummaryPlainText(ciSummary))),
      ),
    );
  }
  return lines.join("\n");
}

function assembleAgentFixAccordion(agentFixPrompt: string): string {
  return [
    "<details>",
    `<summary>${AGENT_FIX_PROMPT_ACCORDION_SUMMARY}</summary>`,
    "",
    "```",
    agentFixPrompt,
    "```",
    "",
    "</details>",
  ].join("\n");
}

export function renderReviewPointerLensMarker(mode: AnyReviewLens): string {
  return `<!-- pr-agent:review-pointer lens=${escapeHtmlCommentAttr(mode)} -->`;
}

export function renderSpecialistReviewBody(params: {
  readonly specialist: FindingSource;
  readonly progressCommentUrl: string;
  readonly lensMarker?: string;
}): string {
  const note = renderGitHubAlert(
    REVIEW_OVERVIEW_ALERT,
    `Track this run on the [progress stub](${params.progressCommentUrl}) in the PR conversation.`,
  );
  const tagline = `\`${params.specialist}\` Here's what the ${params.specialist} found.`;
  return [note, "", tagline, ...(params.lensMarker ? [params.lensMarker] : [])].join("\n");
}

export type ReviewActionLineCoverage = {
  readonly kind: "full" | "partial" | "none";
  readonly failed: readonly string[];
  readonly unread?: boolean;
  readonly unjudged?: readonly string[];
  readonly skipped?: readonly SpecialistId[];
};

type ReviewSummaryRenderCtx = RenderContext & {
  summarySentinel: string;
  placements: readonly SummaryPlacement[];
  findingView: FindingView;
  mode: AnyReviewLens;
  runFooter: ReviewRunFooterMeta;
  staleReview?: boolean;
  cachedDiffIndex?: CachedPrDiffIndex;
  ciSummary?: CiSummary | null;
  ciVersion?: number;
  coverage?: ReviewActionLineCoverage;
  policyAlert?: string;
};

type CarriedSummaryRow = readonly [FindingViewRow, InventoryFinding];

function carriedSummaryRows(view: FindingView): CarriedSummaryRow[] {
  return view.rows.flatMap((row): CarriedSummaryRow[] =>
    row.observedThisRun || row.held == null ? [] : [[row, row.held]],
  );
}

function isDurableCarriedRow([, held]: CarriedSummaryRow): boolean {
  return held.source === "summary";
}

function formatFailedSpecialistNames(failed: readonly string[]): string {
  if (failed.length === 0) return "";
  if (failed.length === 1) return failed[0] ?? "";
  if (failed.length === 2) return `${failed[0]} and ${failed[1]}`;
  return `${failed.slice(0, -1).join(", ")}, and ${failed[failed.length - 1]}`;
}

export function formatReviewCoverageStatus(coverage: ReviewActionLineCoverage): string {
  const failed = coverage.failed.length > 0;
  const names = failed ? formatFailedSpecialistNames(coverage.failed) : "";
  const unjudged = coverage.unjudged ?? [];
  const unjudgedText =
    unjudged.length > 0 ? `not judged: ${formatFailedSpecialistNames(unjudged)}` : "";
  if (unjudgedText.length > 0 && !failed && coverage.unread !== true && coverage.kind !== "none") {
    return unjudgedText;
  }
  let base = "with full coverage";
  if (coverage.unread && failed && coverage.kind === "partial") {
    base = `except ${names}, with unread files`;
  } else if (coverage.unread) {
    base = "with unread files";
  } else if (coverage.kind !== "full" && failed && coverage.kind === "none") {
    base = `with no coverage (${names} failed)`;
  } else if (coverage.kind !== "full" && failed) {
    base = `except ${names}`;
  } else if (coverage.kind === "partial" || (coverage.skipped?.length ?? 0) > 0) {
    base = "with partial coverage";
  }
  return unjudgedText.length > 0 ? `${base}, ${unjudgedText}` : base;
}

export function formatFindingCountClause(openCount: number, blockingCount: number): string {
  if (openCount === 0) return "No findings, ready to merge";
  if (blockingCount === 0) {
    return openCount === 1
      ? "1 open finding, none blocks merge"
      : `${openCount} open findings, none block merge`;
  }
  if (blockingCount >= openCount) {
    return openCount === 1 ? "1 finding blocks merge" : `${openCount} findings block merge`;
  }
  return `${blockingCount} of ${openCount} open findings block merge`;
}

export function renderReviewActionLine(input: {
  openCount: number;
  blockingCount: number;
  followUpCount: number;
  ciStatusText: string;
  coverageStatusText: string;
  suppressReadyToMerge?: boolean;
  unjudged?: boolean;
  skipped?: readonly SpecialistId[];
}): string {
  const followUpSegment =
    input.openCount > 0 && input.followUpCount > 0
      ? ` ${input.followUpCount === 1 ? "1 follow-up" : `${input.followUpCount} follow-ups`}.`
      : "";
  const findingClause =
    input.unjudged === true && input.openCount === 0
      ? "Review not fully judged"
      : input.suppressReadyToMerge && input.openCount === 0
        ? "No findings"
        : formatFindingCountClause(input.openCount, input.blockingCount);
  const skippedNames =
    input.skipped != null && input.skipped.length > 0
      ? formatFailedSpecialistNames(input.skipped)
      : "";
  const specialistsSentence =
    skippedNames.length > 0
      ? `Specialists ran ${input.coverageStatusText}; ${skippedNames} skipped as not applicable.`
      : `All specialists ran ${input.coverageStatusText}.`;
  return `${findingClause}.${followUpSegment} ${input.ciStatusText}. ${specialistsSentence}`;
}

export function renderFollowUpsCell(items: readonly string[]): string {
  return items.map((item, index) => `${index + 1}. ${escapeTablePlainCell(item)}`).join("<br>");
}

function buildReviewSummaryBody(
  payload: ReviewPayload,
  ctx: ReviewSummaryRenderCtx,
  options: SummaryRenderOptions,
): string {
  const carriedRows = carriedSummaryRows(ctx.findingView);
  let droppableRowsLeft = options.findingRowLimit ?? Number.POSITIVE_INFINITY;
  let durableRowsLeft = options.durableRowLimit ?? Number.POSITIVE_INFINITY;
  const keepRow = (durable: boolean): boolean => {
    if (durable) {
      durableRowsLeft -= 1;
      return durableRowsLeft >= 0;
    }
    droppableRowsLeft -= 1;
    return droppableRowsLeft >= 0;
  };
  const visiblePlacements = ctx.placements.filter((placement) =>
    keepRow(placement.findingRow != null),
  );
  const visibleCarriedRows = carriedRows.filter((row) => keepRow(isDurableCarriedRow(row)));
  const visibleRowCount = visiblePlacements.length + visibleCarriedRows.length;
  const omittedFindingNote =
    options.omittedFindingCount != null && options.omittedFindingCount > 0
      ? `${options.omittedFindingCount} ${REVIEW_SUMMARY_FINDINGS_OMITTED_SUFFIX}`
      : null;
  const coverage = ctx.coverage ?? { kind: "full", failed: [] };
  const unjudgedLenses = coverage.unjudged ?? [];
  const actionLine = renderReviewActionLine({
    openCount: ctx.placements.length + carriedRows.length,
    blockingCount: ctx.findingView.blockingCount,
    ciStatusText: renderReviewActionLineCiStatus(ctx.ciSummary),
    coverageStatusText: formatReviewCoverageStatus(coverage),
    followUpCount: payload.followUps.length,
    suppressReadyToMerge:
      coverage.kind !== "full" || coverage.unread === true || (coverage.skipped?.length ?? 0) > 0,
    unjudged: unjudgedLenses.length > 0,
    skipped: coverage.skipped,
  });

  const rows: string[] = [
    ctx.summarySentinel,
    "",
    renderGitHubAlert(REVIEW_OVERVIEW_ALERT, actionLine),
    "",
  ];
  if (unjudgedLenses.length > 0) {
    rows.push(`Judgment did not finish for ${formatFailedSpecialistNames(unjudgedLenses)}.`, "");
  }
  if (ctx.policyAlert) {
    rows.push(renderGitHubAlert("WARNING", ctx.policyAlert), "");
  }

  const tableRows: Array<[string, string]> = [
    [renderTableStrong("Size"), renderTableCode(payload.size)],
  ];
  const summaryOnlyAccordions: string[] = [];

  if (visibleRowCount === 0) {
    tableRows.push([
      renderTableStrong("Findings"),
      escapeTableHtml(omittedFindingNote ?? REVIEW_FINDINGS_NONE),
    ]);
  } else {
    for (const placement of visiblePlacements) {
      const f = placement.finding;
      tableRows.push([
        renderTableStrong(renderSeverityLabel(f)),
        options.minimalDurableRows && placement.findingRow
          ? renderMinimalDurableRowCellHtml(placement, placement.findingRow, ctx)
          : renderFindingTableCellHtml(
              placement,
              ctx,
              { title: f.title, detail: f.detail, fixPrompt: f.fixPrompt },
              options.compact,
            ),
      ]);
      if (
        options.includeSummaryAccordions &&
        !placement.inlinePosted &&
        f.severity !== "P3" &&
        f.fixPrompt.length > 0
      ) {
        summaryOnlyAccordions.push(
          ...renderSummaryOnlyFixAccordion(f.severity, f.title, f.fixPrompt),
        );
      }
    }
    for (const [row, held] of visibleCarriedRows) {
      tableRows.push([
        renderTableStrong(findingSeverityLabel(row.severity)),
        renderCarriedFindingCell(row, held),
      ]);
    }
  }

  if (shouldRenderCiSummaryRow(ctx.ciSummary)) {
    tableRows.push([
      renderTableStrong("CI"),
      renderCiSummaryCell(ctx.ciSummary, ctx.headSha, ctx.ciVersion),
    ]);
  }
  tableRows.push([renderTableStrong("Mergeability"), escapeTablePlainCell(payload.mergeability)]);
  tableRows.push([renderTableStrong("Blast Radius"), escapeTablePlainCell(payload.blastRadius)]);
  if (payload.followUps.length > 0) {
    tableRows.push([renderTableStrong("Follow-ups"), renderFollowUpsCell(payload.followUps)]);
  }
  rows.push(renderKeyValueTable(tableRows));

  const resolvedThisRun = renderResolvedThisRun(ctx.findingView);
  if (resolvedThisRun.length > 0) rows.push("", resolvedThisRun);
  if (summaryOnlyAccordions.length > 0) rows.push("", ...summaryOnlyAccordions);
  if (options.includeAgentFixAccordion && ctx.placements.length > 0) {
    rows.push(
      "",
      assembleAgentFixAccordion(renderAgentFixPrompt(payload, ctx, ctx.placements, ctx.ciSummary)),
    );
  }
  if (ctx.findingView.completeness !== "complete") {
    rows.push("", renderGitHubAlert(REVIEW_OVERVIEW_ALERT, FINDING_INVENTORY_UNAVAILABLE_NOTE));
  }
  if (options.compactionNote) {
    rows.push("", renderGitHubAlert(REVIEW_OVERVIEW_ALERT, REVIEW_SUMMARY_COMPACTION_NOTE));
  }
  if (omittedFindingNote != null && visibleRowCount > 0) {
    rows.push("", renderGitHubAlert(REVIEW_OVERVIEW_ALERT, omittedFindingNote));
  }
  rows.push(
    "",
    renderStaleReviewMetadataComment({
      headSha: ctx.headSha,
      mode: ctx.mode,
      stale: ctx.staleReview ?? false,
    }),
  );
  if (ctx.hasDescriptionReviewMap) {
    rows.push(
      "",
      `See the [review map](https://github.com/${ctx.owner}/${ctx.repo}/pull/${ctx.prNumber}) in the PR description.`,
    );
  }
  rows.push(
    "",
    renderReviewRunFooter({
      headSha: ctx.headSha,
      durationMs: ctx.runFooter.durationMs,
      model: ctx.runFooter.model,
    }),
  );
  return rows.join("\n").trimEnd();
}

export function fitReviewSummaryBody(
  payload: ReviewPayload,
  ctx: ReviewSummaryRenderCtx,
  maxBodyChars: number,
): string {
  const sortedPlacements = [...ctx.placements].toSorted((a, b) =>
    compareReviewFindingsBySeverityFileLine(a.finding, b.finding),
  );
  const sortedCtx = { ...ctx, placements: sortedPlacements };
  const carriedRows = carriedSummaryRows(ctx.findingView);
  const droppableCount =
    sortedPlacements.filter((placement) => placement.findingRow == null).length +
    carriedRows.filter((row) => !isDurableCarriedRow(row)).length;
  const durableCount = sortedPlacements.length + carriedRows.length - droppableCount;

  const full = buildReviewSummaryBody(payload, sortedCtx, {
    compact: false,
    includeSummaryAccordions: true,
    includeAgentFixAccordion: true,
  });
  if (full.length <= maxBodyChars) return full;

  const compact = buildReviewSummaryBody(payload, sortedCtx, {
    compact: true,
    includeSummaryAccordions: false,
    includeAgentFixAccordion: true,
    compactionNote: true,
  });
  if (compact.length <= maxBodyChars) return compact;

  const trimmed = largestFittingBody(droppableCount - 1, maxBodyChars, (limit) =>
    buildReviewSummaryBody(payload, sortedCtx, {
      compact: true,
      includeSummaryAccordions: false,
      includeAgentFixAccordion: true,
      compactionNote: true,
      findingRowLimit: limit,
      omittedFindingCount: droppableCount - limit,
    }),
  );
  if (trimmed) return trimmed;

  const minimal = (findingRowLimit: number, durableRowLimit: number) =>
    buildReviewSummaryBody(payload, sortedCtx, {
      compact: true,
      minimalDurableRows: true,
      includeSummaryAccordions: false,
      includeAgentFixAccordion: false,
      compactionNote: true,
      findingRowLimit,
      durableRowLimit,
      omittedFindingCount: droppableCount - findingRowLimit + durableCount - durableRowLimit,
    });
  return (
    largestFittingBody(droppableCount, maxBodyChars, (limit) => minimal(limit, durableCount)) ??
    largestFittingBody(durableCount - 1, maxBodyChars, (limit) => minimal(0, limit)) ??
    minimal(0, 0)
  );
}

export function renderReviewSummaryComment(
  payload: ReviewPayload,
  ctx: ReviewSummaryRenderCtx,
): string {
  return fitReviewSummaryBody(payload, ctx, REVIEW_SUMMARY_BODY_MAX_CHARS);
}
