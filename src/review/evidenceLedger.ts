import { createHash } from "node:crypto";
import * as v from "valibot";
import type { CheckoutCoverage } from "../prWorkspace/repositoryReader.ts";
import {
  parseCommentableRightLineRanges,
  type CachedPrDiffIndex,
  type CommentableRightLineRanges,
} from "../prWorkspace/reviewDiffIndex.ts";
import { redactReviewText } from "./findingPipeline.ts";
import type { ReviewFinding } from "./reviewSchema.ts";

export const evidenceDescriptorSchema = v.pipe(
  v.strictObject({
    version: v.literal(1),
    kind: v.literal("file_range"),
    path: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
    startLine: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    endLine: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    headSha: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    contentHash: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
  }),
  v.check((read) => read.endLine >= read.startLine),
  v.check((read) => read.path === normalizeEvidencePath(read.path)),
);

export type EvidenceDescriptor = v.InferOutput<typeof evidenceDescriptorSchema>;

export type DeliveredFileRead = {
  readonly path: string;
  readonly headSha: string;
  readonly tool: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
  readonly clampedLines?: readonly number[];
};

export type EvidenceRead = {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly contentHash: string;
  readonly headSha: string;
  readonly tool: string;
  readonly recordedAt: string;
  readonly descriptor?: EvidenceDescriptor;
};

export const OPENED_PATH_MAX_CHARS = 4096;

export function normalizeEvidencePath(path: string): string {
  return path.replace(/^\.\//, "");
}

export function hashNormalizedLineText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function segmentsExcluding(
  startLine: number,
  endLine: number,
  excluded?: readonly number[],
): [number, number][] {
  if (startLine > endLine) return [];
  if (!excluded || excluded.length === 0) return [[startLine, endLine]];
  const sorted = [...new Set(excluded)]
    .filter((line) => line >= startLine && line <= endLine)
    .toSorted((a, b) => a - b);
  const segments: [number, number][] = [];
  let cur = startLine;
  for (const line of sorted) {
    if (line > cur) segments.push([cur, line - 1]);
    cur = line + 1;
  }
  if (cur <= endLine) segments.push([cur, endLine]);
  return segments;
}

export function recordDeliveredFileRead(ledger: EvidenceLedger, params: DeliveredFileRead) {
  if (params.content.length === 0 || params.startLine <= 0 || params.endLine <= 0) return;
  const segments = segmentsExcluding(params.startLine, params.endLine, params.clampedLines);
  if (segments.length === 0) return;
  const lines = params.content.replace(/\r\n/g, "\n").split("\n");
  const fullHash = hashNormalizedLineText(params.content);
  const normalizedPath = normalizeEvidencePath(params.path);
  for (const [startLine, endLine] of segments) {
    ledger.record({
      path: params.path,
      startLine,
      endLine,
      contentHash: fullHash,
      headSha: params.headSha,
      tool: params.tool,
      ...(endLine - params.startLine < lines.length
        ? {
            descriptor: {
              version: 1 as const,
              kind: "file_range" as const,
              path: normalizedPath,
              startLine,
              endLine,
              contentHash: hashNormalizedLineText(
                lines
                  .slice(startLine - params.startLine, endLine - params.startLine + 1)
                  .join("\n"),
              ),
              headSha: params.headSha,
            },
          }
        : {}),
    });
  }
}

export async function revalidateEvidenceDescriptors(
  ledger: EvidenceLedger,
  descriptors: readonly unknown[],
  read: (descriptor: EvidenceDescriptor) => Promise<DeliveredFileRead | null>,
): Promise<boolean> {
  const parsed = v.safeParse(v.array(evidenceDescriptorSchema), descriptors);
  if (!parsed.success || parsed.output.some((entry) => entry.headSha !== ledger.headSha))
    return false;
  const staged = createEvidenceLedger(ledger.headSha);
  for (const descriptor of parsed.output) {
    const fresh = await read(descriptor);
    if (
      !fresh ||
      fresh.headSha !== descriptor.headSha ||
      normalizeEvidencePath(fresh.path) !== descriptor.path ||
      fresh.startLine !== descriptor.startLine ||
      fresh.endLine !== descriptor.endLine ||
      fresh.content.length === 0 ||
      (fresh.clampedLines?.some((line) => line >= fresh.startLine && line <= fresh.endLine) ??
        false)
    )
      return false;
    const lines = fresh.content.replace(/\r\n/g, "\n").split("\n");
    const count = descriptor.endLine - descriptor.startLine + 1;
    if (
      lines.length < count ||
      (lines.length > count && !(lines.length === count + 1 && lines.at(-1) === "")) ||
      hashNormalizedLineText(lines.slice(0, count).join("\n")) !== descriptor.contentHash
    )
      return false;
    recordDeliveredFileRead(staged, fresh);
  }
  for (const { recordedAt: _recordedAt, ...entry } of staged.snapshot()) ledger.record(entry);
  return true;
}

export type EvidenceLedger = {
  readonly headSha: string;
  record: (read: Omit<EvidenceRead, "recordedAt">) => void;
  noteOpened: (path: string) => void;
  hasOpened: (path: string) => boolean;
  openedPaths: () => readonly string[];
  deliveredRangesForPath: (path: string) => readonly (readonly [number, number])[];
  hasDeliveredRangeForPath: (path: string, requiredRanges?: CommentableRightLineRanges) => boolean;
  covers: (path: string, startLine: number, endLine: number) => boolean;
  snapshot: () => readonly EvidenceRead[];
};

function rangesIntersect(
  delivered: readonly (readonly [number, number])[],
  requiredRanges?: CommentableRightLineRanges,
): boolean {
  if (delivered.length === 0) return false;
  if (requiredRanges == null || requiredRanges.length === 0) return true;
  return requiredRanges.every(([hunkStart, hunkEnd]) =>
    delivered.some(([readStart, readEnd]) => readStart <= hunkEnd && readEnd >= hunkStart),
  );
}

export function createEvidenceLedger(headSha: string): EvidenceLedger {
  const reads: EvidenceRead[] = [];
  const readsByPath = new Map<string, EvidenceRead[]>();
  const opened = new Set<string>();

  const deliveredRangesForPath = (path: string): readonly (readonly [number, number])[] => {
    const bucket = readsByPath.get(normalizeEvidencePath(path));
    if (!bucket) return [];
    const ranges: [number, number][] = [];
    for (const read of bucket) {
      if (read.headSha !== headSha) continue;
      if (read.startLine == null || read.endLine == null) continue;
      if (read.startLine <= 0 || read.endLine < read.startLine) continue;
      ranges.push([read.startLine, read.endLine]);
    }
    return ranges;
  };

  return {
    headSha,
    record(read) {
      const path = normalizeEvidencePath(read.path);
      opened.add(path);
      const entry: EvidenceRead = {
        ...read,
        path,
        recordedAt: new Date().toISOString(),
      };
      reads.push(entry);
      const bucket = readsByPath.get(path);
      if (bucket) bucket.push(entry);
      else readsByPath.set(path, [entry]);
    },
    noteOpened(path) {
      opened.add(normalizeEvidencePath(path));
    },
    hasOpened(path) {
      return opened.has(normalizeEvidencePath(path));
    },
    openedPaths() {
      return [...opened].toSorted();
    },
    deliveredRangesForPath,
    hasDeliveredRangeForPath(path, requiredRanges) {
      return rangesIntersect(deliveredRangesForPath(path), requiredRanges);
    },
    covers(path, startLine, endLine) {
      const bucket = readsByPath.get(normalizeEvidencePath(path));
      if (!bucket) return false;
      return bucket.some((read) => {
        if (read.headSha !== headSha) return false;
        const evidenceStart = read.startLine ?? 1;
        const evidenceEnd = read.endLine ?? evidenceStart;
        return evidenceStart <= startLine && evidenceEnd >= endLine;
      });
    },
    snapshot() {
      return [...reads];
    },
  };
}

export function unreadChangedPaths(params: {
  readonly ledgers: readonly EvidenceLedger[];
  readonly changedFiles: readonly { readonly path: string; readonly status: string }[];
  readonly isPathInCheckout: (path: string) => boolean;
  readonly diffIndex?: CachedPrDiffIndex;
}): readonly string[] {
  const unread: string[] = [];
  for (const file of params.changedFiles) {
    if (file.status === "deleted") continue;
    const path = normalizeEvidencePath(file.path);
    if (!params.isPathInCheckout(path)) continue;
    const diffEntry = params.diffIndex?.files.get(path) ?? params.diffIndex?.files.get(file.path);
    const requiredRanges =
      diffEntry != null &&
      !diffEntry.patchOmitted &&
      diffEntry.commentableRightLineRanges.length > 0
        ? diffEntry.commentableRightLineRanges
        : undefined;
    const combinedDelivered: [number, number][] = [];
    for (const ledger of params.ledgers) {
      for (const range of ledger.deliveredRangesForPath(path)) {
        combinedDelivered.push([range[0], range[1]]);
      }
    }
    if (rangesIntersect(combinedDelivered, requiredRanges)) continue;
    unread.push(path);
  }
  return unread;
}

const UNREAD_CHANGED_FILES_LABEL = "Unread changed files:";

export function unreadChangedFilesNote(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).map((path) => redactReviewText(path));
  const rest = paths.length - shown.length;
  const more = rest > 0 ? ` (+${rest} more)` : "";
  return `${UNREAD_CHANGED_FILES_LABEL} ${shown.join(", ")}${more}.`;
}

export type DeliveredWorkspaceEvidence =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly content: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly clampedLines: readonly number[] | null;
    }
  | {
      readonly kind: "diff";
      readonly path: string;
      readonly diff: string;
    };

export function extractDeliveredWorkspaceEvidence(
  delivered: unknown,
): DeliveredWorkspaceEvidence | null {
  if (delivered === null || typeof delivered !== "object" || Array.isArray(delivered)) return null;
  const row = delivered as Record<string, unknown>;
  if (row.refused === true) return null;
  if (typeof row.path !== "string") return null;
  const path = normalizeEvidencePath(row.path);
  if (path.length === 0) return null;

  if (typeof row.content === "string") {
    if (row.clampedLines != null && !Array.isArray(row.clampedLines)) {
      return {
        kind: "file",
        path,
        content: row.content,
        startLine: 1,
        endLine: 0,
        clampedLines: null,
      };
    }
    const startLine = typeof row.startLine === "number" ? row.startLine : 1;
    const lineCount = row.content.split("\n").length;
    const computedEnd = startLine + Math.max(lineCount, 1) - 1;
    const endLine =
      typeof row.endLine === "number" ? Math.min(row.endLine, computedEnd) : computedEnd;
    const clampedLines = Array.isArray(row.clampedLines)
      ? row.clampedLines.filter((line): line is number => typeof line === "number")
      : [];
    return { kind: "file", path, content: row.content, startLine, endLine, clampedLines };
  }

  if (row.availability === "available" && typeof row.diff === "string" && row.diff.length > 0) {
    return { kind: "diff", path, diff: row.diff };
  }

  return null;
}

export function eligibleOpenedPathFromWorkspaceResult(delivered: unknown): string | null {
  return extractDeliveredWorkspaceEvidence(delivered)?.path ?? null;
}

export function recordDeliveredWorkspaceEvidence(
  delivered: unknown,
  params: {
    readonly tool: string;
    readonly ledger?: EvidenceLedger;
    readonly headSha?: string;
  },
): void {
  if (!params.ledger || !params.headSha) return;
  const evidence = extractDeliveredWorkspaceEvidence(delivered);
  if (!evidence) return;
  if (evidence.kind === "file") {
    params.ledger.noteOpened(evidence.path);
    if (evidence.content.length === 0 || evidence.clampedLines === null) return;
    recordDeliveredFileRead(params.ledger, {
      path: evidence.path,
      headSha: params.headSha,
      tool: params.tool,
      startLine: evidence.startLine,
      endLine: evidence.endLine,
      content: evidence.content,
      clampedLines: evidence.clampedLines,
    });
    return;
  }
  params.ledger.noteOpened(evidence.path);
  const contentHash = hashNormalizedLineText(evidence.diff);
  for (const [startLine, endLine] of parseCommentableRightLineRanges(evidence.diff)) {
    params.ledger.record({
      path: evidence.path,
      startLine,
      endLine,
      contentHash,
      headSha: params.headSha,
      tool: params.tool,
    });
  }
}

type EvidenceAnchor = Pick<ReviewFinding, "file" | "startLine" | "endLine">;

export type EvidenceRejectedFinding<T extends EvidenceAnchor = ReviewFinding> = {
  readonly finding: T;
  readonly reasonCode: string;
};

export function assertFindingsHaveEvidence<T extends EvidenceAnchor>(
  findings: readonly T[],
  ledger: EvidenceLedger,
  headSha: string,
  opts?: {
    readonly checkoutCoverage?: CheckoutCoverage;
    readonly isPathInCheckout?: (path: string) => boolean;
  },
): { accepted: T[]; rejected: EvidenceRejectedFinding<T>[] } {
  const accepted: T[] = [];
  const rejected: EvidenceRejectedFinding<T>[] = [];
  const headMatches = ledger.headSha === headSha;

  for (const finding of findings) {
    if (headMatches && ledger.covers(finding.file, finding.startLine, finding.endLine)) {
      accepted.push(finding);
      continue;
    }
    if (!headMatches) {
      rejected.push({
        finding,
        reasonCode: "head_sha_mismatch",
      });
      continue;
    }
    const path = normalizeEvidencePath(finding.file);
    const sparseWithoutCheckout =
      opts?.checkoutCoverage?.mode === "sparse" &&
      opts.isPathInCheckout != null &&
      !opts.isPathInCheckout(path);

    rejected.push({
      finding,
      reasonCode: sparseWithoutCheckout ? "sparse_path_no_evidence" : "no_evidence",
    });
  }

  return { accepted, rejected };
}
