import assert from "node:assert/strict";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import {
  createCachedPrDiffIndex,
  ingestListPullRequestFilesResult,
  parseCommentableRightLineRanges,
  resolveInlineAnchorLine,
} from "../../src/prWorkspace/reviewDiffIndex.ts";
import type { FuzzTarget } from "../types.ts";

type DiffLineKind = "add" | "del" | "ctx";

type HunkLine = {
  readonly kind: DiffLineKind;
  readonly body: string;
};

type GeneratedHunk = {
  readonly startGap: number;
  readonly lines: readonly HunkLine[];
};

const bodyGen = gen.oneOf(
  gen.constant("const x = 1;"),
  gen.constant("++counter;"),
  gen.constant("--counter;"),
  gen.constant("-- sql comment"),
  gen.constant("++"),
  gen.constant("--"),
  gen.constant(""),
  gen.constant("return x;"),
);

const hunkGen = gen.record({
  startGap: gen.int({ min: 1, max: 5 }),
  lines: gen.array(
    gen.record({
      kind: gen.constantFrom("add" as const, "del" as const, "ctx" as const),
      body: bodyGen,
    }),
    { minLength: 1, maxLength: 8 },
  ),
});

function buildUnifiedPatch(hunks: readonly GeneratedHunk[]): {
  readonly patch: string;
  readonly expectedRightLines: readonly number[];
} {
  const patchLines: string[] = [];
  const expectedRightLines: number[] = [];
  let leftCursor = 1;
  let rightCursor = 1;

  for (const hunk of hunks) {
    leftCursor += hunk.startGap;
    rightCursor += hunk.startGap;
    const leftCount = hunk.lines.filter((l) => l.kind !== "add").length;
    const rightCount = hunk.lines.filter((l) => l.kind !== "del").length;
    patchLines.push(`@@ -${leftCursor},${leftCount} +${rightCursor},${rightCount} @@`);
    let r = rightCursor;
    for (const line of hunk.lines) {
      if (line.kind === "add") {
        patchLines.push(`+${line.body}`);
        expectedRightLines.push(r);
        r += 1;
      } else if (line.kind === "ctx") {
        patchLines.push(` ${line.body}`);
        expectedRightLines.push(r);
        r += 1;
      } else {
        patchLines.push(`-${line.body}`);
      }
    }
    leftCursor += leftCount;
    rightCursor += rightCount;
  }

  return { patch: patchLines.join("\n"), expectedRightLines };
}

export const diffIndexTarget: FuzzTarget = {
  name: "diff-index",
  spec: "src/prWorkspace/reviewDiffIndex.ts",
  description:
    "Fuzzes parseCommentableRightLineRanges and resolveInlineAnchorLine on unified diff hunks",
  async run(options: PropertyOptions) {
    await property(gen.array(hunkGen, { minLength: 1, maxLength: 4 }), (hunks) => {
      const { patch, expectedRightLines } = buildUnifiedPatch(hunks);
      const ranges = parseCommentableRightLineRanges(patch);

      const actualLines: number[] = [];
      for (let i = 0; i < ranges.length; i += 1) {
        const range = ranges[i];
        assert.ok(range != null);
        const [start, end] = range;
        assert.ok(start <= end, `inverted diff range [${start}, ${end}]`);
        if (i > 0) {
          const prev = ranges[i - 1];
          assert.ok(
            prev != null && prev[1] + 1 < start,
            "ranges must be sorted, disjoint, and coalesced",
          );
        }
        for (let line = start; line <= end; line += 1) {
          actualLines.push(line);
        }
      }

      assert.deepEqual(
        actualLines,
        expectedRightLines,
        `parseCommentableRightLineRanges dropped or misparsed right lines for patch:\n${patch}`,
      );

      const index = createCachedPrDiffIndex();
      ingestListPullRequestFilesResult(index, {
        files: [{ filename: "src/a.ts", patch }],
      });
      for (const line of expectedRightLines) {
        assert.equal(resolveInlineAnchorLine(index, "src/a.ts", line, line), line);
      }
    }).run({
      ...options,
      name: "diff-index-hunk-parsing",
      testCommand: "npm run fuzz -- diff-index",
    });
  },
};
