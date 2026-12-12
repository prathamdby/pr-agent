import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  createEvidenceLedger,
  hashNormalizedLineText,
  recordDeliveredFileRead,
  revalidateEvidenceDescriptors,
  segmentsExcluding,
  type EvidenceDescriptor,
} from "../../src/review/evidenceLedger.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/evidence_ledger.spock");

type EvidenceOp =
  | {
      readonly kind: "record";
      readonly head: "H1" | "H2";
      readonly start: number;
      readonly end: number;
      readonly clamped: number | null;
    }
  | {
      readonly kind: "revalidate";
      readonly lines: readonly number[];
      readonly failLast: boolean;
    };

const opGen = gen.oneOf(
  gen.record({
    kind: gen.constant("record"),
    head: gen.constantFrom("H1", "H2"),
    start: gen.int({ min: 1, max: 3 }),
    end: gen.int({ min: 1, max: 3 }),
    clamped: gen.oneOf(gen.constant(null), gen.int({ min: 1, max: 3 })),
  }),
  gen.record({
    kind: gen.constant("revalidate"),
    lines: gen.array(gen.int({ min: 1, max: 3 }), { minLength: 1, maxLength: 3 }),
    failLast: gen.bool(),
  }),
);

function coveredLines(ledger: ReturnType<typeof createEvidenceLedger>): number[] {
  const result: number[] = [];
  for (let line = 1; line <= 3; line += 1) {
    if (ledger.covers("src/app.ts", line, line)) result.push(line);
  }
  return result;
}

export const evidenceLedgerTarget: FuzzTarget = {
  name: "evidence-ledger",
  spec: "spec/evidence_ledger.spock",
  description:
    "Fuzzes segmentsExcluding, recordDeliveredFileRead, covers, and revalidateEvidenceDescriptors against evidence_ledger.spock",
  async run(options: PropertyOptions) {
    await property(
      gen.int({ min: -2, max: 12 }),
      gen.int({ min: -2, max: 12 }),
      gen.array(gen.int({ min: -2, max: 12 }), { minLength: 0, maxLength: 6 }),
      (startLine: number, endLine: number, excluded: number[]) => {
        const segments = segmentsExcluding(startLine, endLine, excluded);
        const excludedSet = new Set(excluded);
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i];
          assert.ok(seg != null);
          const [s, e] = seg;
          assert.ok(
            s <= e,
            `segmentsExcluding(${startLine}, ${endLine}, ${JSON.stringify(excluded)}) produced inverted segment [${s}, ${e}]`,
          );
          assert.ok(s >= startLine && e <= endLine, "segment out of bounds");
          for (let line = s; line <= e; line += 1) {
            assert.equal(excludedSet.has(line), false, `excluded line ${line} leaked into segment`);
          }
          if (i > 0) {
            const prev = segments[i - 1];
            assert.ok(prev != null && prev[1] < s, "segments must be strictly sorted and disjoint");
          }
        }
        if (startLine <= endLine) {
          for (let line = startLine; line <= endLine; line += 1) {
            const inSegments = segments.some(([s, e]) => line >= s && line <= e);
            assert.equal(inSegments, !excludedSet.has(line));
          }
        } else {
          assert.equal(
            segments.length,
            0,
            `segmentsExcluding(${startLine}, ${endLine}, ${JSON.stringify(excluded)}) must return [] when startLine > endLine`,
          );
        }
      },
    ).run({
      ...options,
      name: "segments-excluding-algebraic",
      testCommand: "npm run fuzz -- evidence-ledger",
    });

    await property(gen.array(opGen, { minLength: 1, maxLength: 10 }), async (ops: EvidenceOp[]) => {
      const ledger = createEvidenceLedger("H1");
      let revalidationFailed = false;
      const trace = createSpockTrace().init({
        ledger_head: "H1",
        covered: [],
        staged: [],
        revalidating: false,
        revalidation_failed: false,
        partial_commit_observed: false,
      });

      for (const op of ops) {
        if (op.kind === "record") {
          const start = Math.min(op.start, op.end);
          const end = Math.max(op.start, op.end);
          const content = Array.from(
            { length: end - start + 1 },
            (_, i) => `line ${start + i}`,
          ).join("\n");
          recordDeliveredFileRead(ledger, {
            path: "./src/app.ts",
            headSha: op.head,
            tool: "readWorkspaceFile",
            startLine: start,
            endLine: end,
            content,
            ...(op.clamped != null ? { clampedLines: [op.clamped] } : {}),
          });
          trace.step(
            {
              ledger_head: "H1",
              covered: coveredLines(ledger),
              staged: [],
              revalidating: false,
              revalidation_failed: revalidationFailed,
              partial_commit_observed: false,
            },
            "record_read",
            [op.head, start, end, op.clamped == null ? "None" : { Some: op.clamped }],
          );
        } else {
          const beforeCovered = coveredLines(ledger);
          const beforeCount = ledger.snapshot().length;
          const uniqueUncovered = [...new Set(op.lines)].filter((l) => !beforeCovered.includes(l));
          if (uniqueUncovered.length === 0) continue;

          revalidationFailed = false;
          trace.step(
            {
              ledger_head: "H1",
              covered: beforeCovered,
              staged: [],
              revalidating: true,
              revalidation_failed: false,
              partial_commit_observed: false,
            },
            "begin_revalidation",
            [],
          );

          const descriptors: EvidenceDescriptor[] = uniqueUncovered.map((line) => ({
            version: 1,
            kind: "file_range",
            path: "src/app.ts",
            startLine: line,
            endLine: line,
            headSha: "H1",
            contentHash: hashNormalizedLineText(`reval-${line}`),
          }));

          const staged: number[] = [];
          let callIndex = 0;
          const ok = await revalidateEvidenceDescriptors(ledger, descriptors, async (desc) => {
            const idx = callIndex;
            callIndex += 1;
            if (op.failLast && idx === descriptors.length - 1) {
              return {
                path: desc.path,
                headSha: desc.headSha,
                tool: "revalidate",
                startLine: desc.startLine,
                endLine: desc.endLine,
                content: "tampered-content",
              };
            }
            staged.push(desc.startLine);
            trace.step(
              {
                ledger_head: "H1",
                covered: coveredLines(ledger),
                staged: [...staged].toSorted((a, b) => a - b),
                revalidating: true,
                revalidation_failed: false,
                partial_commit_observed: false,
              },
              "revalidate_descriptor_ok",
              [desc.startLine],
            );
            return {
              path: desc.path,
              headSha: desc.headSha,
              tool: "revalidate",
              startLine: desc.startLine,
              endLine: desc.endLine,
              content: `reval-${desc.startLine}`,
            };
          });

          if (op.failLast) {
            assert.equal(ok, false);
            assert.equal(
              ledger.snapshot().length,
              beforeCount,
              "failed revalidation leaked partial writes",
            );
            assert.deepEqual(coveredLines(ledger), beforeCovered);
            revalidationFailed = true;
            trace.step(
              {
                ledger_head: "H1",
                covered: coveredLines(ledger),
                staged: [],
                revalidating: false,
                revalidation_failed: true,
                partial_commit_observed: false,
              },
              "revalidate_descriptor_fail",
              [],
            );
          } else {
            assert.equal(ok, true);
            trace.step(
              {
                ledger_head: "H1",
                covered: coveredLines(ledger),
                staged: [],
                revalidating: false,
                revalidation_failed: false,
                partial_commit_observed: false,
              },
              "commit_revalidation",
              [],
            );
          }
        }
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "evidence-ledger-conformance",
      testCommand: "npm run fuzz -- evidence-ledger",
    });
  },
};
