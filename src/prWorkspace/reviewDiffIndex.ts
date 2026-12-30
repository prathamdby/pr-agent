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

export function createCachedPrDiffIndex(): CachedPrDiffIndex {
  return { truncated: false, files: new Map(), listPullRequestFilesIngested: false };
}

const DIFF_HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseCommentableRightLineRanges(patch: string): CommentableRightLineRanges {
  const ranges: CommentableRightLineRanges = [];
  if (patch === "") return ranges;
  const lines = patch.endsWith("\n") ? patch.slice(0, -1).split("\n") : patch.split("\n");
  let leftLinesRemaining = 0;
  let rightLine = 0;
  let rightLinesRemaining = 0;
  let seenHunk = false;
  let range: [number, number] | undefined;

  const add = (line: number) => {
    if (range && line === range[1] + 1) {
      range[1] = line;
    } else {
      if (range) ranges.push(range);
      range = [line, line];
    }
  };

  for (const rawLine of lines) {
    if (rawLine.startsWith("@@")) {
      const m = DIFF_HUNK_RE.exec(rawLine);
      if (!m) break;
      const parsedLeft = Number(m[1] ?? "1");
      const parsedRightLine = Number(m[2]);
      const parsedRightCount = Number(m[3] ?? "1");
      if (
        !Number.isSafeInteger(parsedLeft) ||
        parsedLeft < 0 ||
        !Number.isSafeInteger(parsedRightLine) ||
        parsedRightLine < 0 ||
        !Number.isSafeInteger(parsedRightCount) ||
        parsedRightCount < 0
      ) {
        break;
      }
      leftLinesRemaining = parsedLeft;
      rightLine = parsedRightLine;
      rightLinesRemaining = parsedRightCount;
      seenHunk = true;
      continue;
    }
    if (!seenHunk) continue;
    if (rightLinesRemaining === 0) {
      if (rawLine.length === 0 || rawLine.startsWith("\\")) continue;
      if (leftLinesRemaining > 0 && rawLine.startsWith("-") && !rawLine.startsWith("--- ")) {
        leftLinesRemaining -= 1;
        continue;
      }
      break;
    }
    if (rawLine.startsWith("+")) {
      if (rightLine < 1 || !Number.isSafeInteger(rightLine)) break;
      add(rightLine);
      rightLine += 1;
      rightLinesRemaining -= 1;
    } else if (rawLine.startsWith(" ") || rawLine.length === 0) {
      if (rightLine < 1 || !Number.isSafeInteger(rightLine)) break;
      add(rightLine);
      rightLine += 1;
      leftLinesRemaining = Math.max(0, leftLinesRemaining - 1);
      rightLinesRemaining -= 1;
    } else if (rawLine.startsWith("-") && (leftLinesRemaining > 0 || !rawLine.startsWith("---"))) {
      leftLinesRemaining = Math.max(0, leftLinesRemaining - 1);
      continue;
    } else if (rawLine.startsWith("\\")) {
      continue;
    } else {
      break;
    }
  }
  if (range) ranges.push(range);
  return ranges;
}

export function ingestListPullRequestFilesResult(
  index: CachedPrDiffIndex,
  result: ListPullRequestFilesToolResult,
) {
  index.listPullRequestFilesIngested = true;
  if (result.truncated) index.truncated = true;
  for (const file of result.files ?? []) {
    if (index.files.has(file.filename)) continue;
    const patch = file.patchOmitted === true ? undefined : file.patch;
    const patchOmitted = !patch;
    index.files.set(file.filename, {
      patchOmitted,
      commentableRightLineRanges: patch ? parseCommentableRightLineRanges(patch) : [],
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
): number | null {
  const entry = index?.files.get(file);
  if (!entry || entry.patchOmitted || entry.commentableRightLineRanges.length === 0) return null;
  const lo = Math.min(startLine, endLine);
  const hi = Math.max(startLine, endLine);
  let anchor: number | null = null;
  for (const [start, end] of entry.commentableRightLineRanges) {
    if (end < lo || start > hi) continue;
    const candidate = Math.max(lo, start);
    if (anchor === null || candidate < anchor) anchor = candidate;
  }
  return anchor;
}
