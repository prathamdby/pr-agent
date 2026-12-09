import type { GovernedReadWindow } from "../../agent/tools/workspaceToolset.ts";
import type { DeliveredFileRead, EvidenceLedger } from "../findings/evidenceLedger.ts";
import {
  JUDGMENT_EXCERPT_CONTEXT_LINES,
  JUDGMENT_EXCERPT_MAX_LINES,
  JUDGMENT_EXCERPT_MAX_TOTAL_BYTES,
} from "../../settings/index.ts";
import { awaitingCandidates } from "./judgmentDisposition.ts";
import type { FindingLedger, SpecialistId } from "./orchestratorTypes.ts";
import type { SpecialistReport } from "./specialistReport.ts";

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
    return ((pinnedReturn: { readonly startLine: number; readonly endLine: number }) =>
      pinnedReturn)({
      startLine: Math.max(1, candidate.endLine - maxLinesPerExcerpt + 1),
      endLine: candidate.endLine,
    });
  }
  let startLine = Math.max(1, candidate.startLine - contextLines);
  let endLine = Math.min(candidate.endLine + contextLines, startLine + maxLinesPerExcerpt - 1);
  if (endLine < candidate.endLine) {
    endLine = candidate.endLine;
    startLine = Math.max(1, endLine - maxLinesPerExcerpt + 1);
  }
  if (startLine > candidate.startLine) startLine = candidate.startLine;
  return ((pinnedReturn: { readonly startLine: number; readonly endLine: number }) => pinnedReturn)(
    { startLine, endLine },
  );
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
}) {
  const contextLines = params.contextLines ?? JUDGMENT_EXCERPT_CONTEXT_LINES;
  const maxLinesPerExcerpt = params.maxLinesPerExcerpt ?? JUDGMENT_EXCERPT_MAX_LINES;
  const maxTotalBytes = params.maxTotalBytes ?? JUDGMENT_EXCERPT_MAX_TOTAL_BYTES;
  const excerpts: CitedExcerpt[] = [];
  let remainingBytes = maxTotalBytes;
  for (const candidate of awaitingCandidates(
    params.specialist,
    params.report,
    params.findingLedger,
  )) {
    if (!params.evidenceLedger.covers(candidate.file, candidate.startLine, candidate.endLine)) {
      continue;
    }
    const window = excerptWindow(candidate, contextLines, maxLinesPerExcerpt);
    let delivered: DeliveredFileRead | null;
    try {
      delivered = await params.read({
        path: candidate.file,
        startLine: window.startLine,
        endLine: window.endLine,
        headSha: params.headSha,
        allowLineWindowTruncation: true,
      });
    } catch {
      continue;
    }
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
  return ((pinnedReturn: CitedExcerpt[]) => pinnedReturn)(excerpts);
}
