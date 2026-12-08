export type CommentableRightLineRanges = Array<[number, number]>;

type CachedPrFileDiff = {
  readonly patchOmitted: boolean;
  readonly commentableRightLineRanges: CommentableRightLineRanges;
  readonly additions: number;
  readonly deletions: number;
};

export type CachedPrDiffIndex = {
  truncated: boolean;
  files: Map<string, CachedPrFileDiff>;
  listPullRequestFilesIngested: boolean;
};

export function createCachedPrDiffIndex() {
  const index: CachedPrDiffIndex = {
    truncated: false,
    files: new Map(),
    listPullRequestFilesIngested: false,
  };
  return index;
}

const DIFF_HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function parseCommentableRightLineRanges(patch: string) {
  const ranges: CommentableRightLineRanges = [];
  const rows = patch.split("\n");
  if (rows.at(-1) === "") rows.pop();
  let hunk: { next: number; remaining: number } | undefined;
  for (const row of rows) {
    if (row.startsWith("@@")) {
      const header = DIFF_HUNK_RE.exec(row);
      if (header == null) break;
      const next = Number(header[1]);
      const remaining = Number(header[2] ?? "1");
      if (
        !Number.isSafeInteger(remaining) ||
        (remaining > 0 && (next < 1 || !Number.isSafeInteger(next + (remaining - 1))))
      )
        break;
      hunk = { next, remaining };
      continue;
    }
    if (!hunk || row.startsWith("-") || row.startsWith("\\")) continue;
    if (row === "" && hunk.remaining === 0) continue;
    if (row !== "" && row[0] !== "+" && row[0] !== " ") break;
    if (hunk.remaining === 0) break;
    const last = ranges.at(-1);
    if (last && last[1] + 1 === hunk.next) last[1] = hunk.next;
    else ranges.push([hunk.next, hunk.next]);
    hunk.next++;
    hunk.remaining--;
  }
  return ranges;
}

export type ListPullRequestFilesToolResult = {
  truncated?: boolean;
  files?: Array<{
    filename: string;
    patch?: string;
    patchOmitted?: boolean;
    additions?: number;
    deletions?: number;
  }>;
};

export function ingestListPullRequestFilesResult(
  index: CachedPrDiffIndex,
  result: ListPullRequestFilesToolResult,
) {
  index.listPullRequestFilesIngested = true;
  if (result.truncated) {
    index.truncated = true;
  }
  for (const file of result.files ?? []) {
    if (index.files.has(file.filename)) continue;
    const patchOmitted = file.patchOmitted === true || file.patch == null || file.patch === "";
    const commentableRightLineRanges =
      !patchOmitted && file.patch ? parseCommentableRightLineRanges(file.patch) : [];
    index.files.set(file.filename, {
      patchOmitted,
      commentableRightLineRanges,
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    });
  }
}

export function resolveInlineAnchorLine(
  index: CachedPrDiffIndex | undefined,
  file: string,
  startLine: number,
  endLine: number,
) {
  const entry = index?.files.get(file);
  if (!entry || entry.patchOmitted || !validAnchorLine(startLine) || !validAnchorLine(endLine)) {
    return null;
  }
  const lo = Math.min(startLine, endLine);
  const hi = Math.max(startLine, endLine);
  let anchor: number | null = null;
  for (const [start, end] of entry.commentableRightLineRanges) {
    if (end < lo || start > hi) continue;
    const candidate = Math.max(lo, start);
    if (anchor === null || candidate < anchor) {
      anchor = candidate;
    }
  }
  return anchor;
}

function validAnchorLine(line: number) {
  return Number.isSafeInteger(line) && line > 0;
}
