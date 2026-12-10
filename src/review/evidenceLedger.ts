import { createHash } from "node:crypto";
import * as v from "valibot";
import type { CheckoutCoverage } from "../prWorkspace/repositoryReader.ts";
import { parseCommentableRightLineRanges } from "../prWorkspace/reviewDiffIndex.ts";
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

export function persistedOpenedPath(path: string): string | undefined {
  const persisted = redactReviewText(normalizeEvidencePath(path)).slice(0, OPENED_PATH_MAX_CHARS);
  return persisted.length === 0 ? undefined : persisted;
}

export function hashNormalizedLineText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function segmentsExcluding(
  startLine: number,
  endLine: number,
  excluded?: readonly number[],
): [number, number][] {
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
  covers: (path: string, startLine: number, endLine: number) => boolean;
  snapshot: () => readonly EvidenceRead[];
};

export function createEvidenceLedger(headSha: string): EvidenceLedger {
  const reads: EvidenceRead[] = [];
  const readsByPath = new Map<string, EvidenceRead[]>();
  const opened = new Set<string>();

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
}): readonly string[] {
  const unread: string[] = [];
  for (const file of params.changedFiles) {
    if (file.status === "deleted") continue;
    const path = normalizeEvidencePath(file.path);
    if (!params.isPathInCheckout(path)) continue;
    if (params.ledgers.some((ledger) => ledger.hasOpened(path))) continue;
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

export function recordDeliveredWorkspaceEvidence(
  delivered: unknown,
  params: {
    readonly tool: string;
    readonly ledger?: EvidenceLedger;
    readonly headSha?: string;
  },
): void {
  if (!params.ledger || !params.headSha) return;
  if (delivered === null || typeof delivered !== "object" || Array.isArray(delivered)) return;
  const row = delivered as Record<string, unknown>;
  if (typeof row.path === "string" && typeof row.content === "string") {
    params.ledger.noteOpened(row.path);
    if (row.content.length === 0) return;
    if (row.clampedLines != null && !Array.isArray(row.clampedLines)) return;
    const startLine = typeof row.startLine === "number" ? row.startLine : 1;
    const lineCount = row.content.split("\n").length;
    const computedEnd = startLine + Math.max(lineCount, 1) - 1;
    const endLine =
      typeof row.endLine === "number" ? Math.min(row.endLine, computedEnd) : computedEnd;
    const clampedLines = Array.isArray(row.clampedLines)
      ? row.clampedLines.filter((line): line is number => typeof line === "number")
      : [];
    recordDeliveredFileRead(params.ledger, {
      path: row.path,
      headSha: params.headSha,
      tool: params.tool,
      startLine,
      endLine,
      content: row.content,
      clampedLines,
    });
    return;
  }
  if (typeof row.path === "string" && typeof row.diff === "string" && row.diff.length > 0) {
    params.ledger.noteOpened(row.path);
    const contentHash = hashNormalizedLineText(row.diff);
    for (const [startLine, endLine] of parseCommentableRightLineRanges(row.diff)) {
      params.ledger.record({
        path: row.path,
        startLine,
        endLine,
        contentHash,
        headSha: params.headSha,
        tool: params.tool,
      });
    }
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
  _headSha: string,
  opts?: {
    readonly checkoutCoverage?: CheckoutCoverage;
    readonly isPathInCheckout?: (path: string) => boolean;
  },
): { accepted: T[]; rejected: EvidenceRejectedFinding<T>[] } {
  const accepted: T[] = [];
  const rejected: EvidenceRejectedFinding<T>[] = [];

  for (const finding of findings) {
    if (ledger.covers(finding.file, finding.startLine, finding.endLine)) {
      accepted.push(finding);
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
