import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGovernedReviewEvidenceReader } from "../src/agent/tools/workspaceToolset.ts";
import {
  buildCheckoutCoverage,
  createWritableRepositoryReader,
} from "../src/prWorkspace/repositoryReader.ts";
import {
  createEvidenceLedger,
  hashNormalizedLineText,
  normalizeEvidencePath,
  recordDeliveredFileRead,
  recordDeliveredWorkspaceEvidence,
  revalidateEvidenceDescriptors,
  segmentsExcluding,
  unreadChangedFilesNote,
  unreadChangedPaths,
} from "../src/review/evidenceLedger.ts";
import { buildChangedFileSeed, recordChangedFileSeed } from "../src/review/run/reviewRunSetup.ts";
import { recordMaterializedBriefSlices } from "../src/review/orchestrator/orchestratorTools.ts";

describe("evidenceLedger", () => {
  const headSha = "a".repeat(40);

  it("normalizes paths consistently with workspace tools", () => {
    expect(normalizeEvidencePath("back\\slash")).toBe("back\\slash");
    expect(normalizeEvidencePath("./src/a.ts")).toBe("src/a.ts");
  });

  it("covers inclusive line ranges on the same path and headSha", () => {
    const ledger = createEvidenceLedger(headSha);
    ledger.record({
      path: "src/a.ts",
      startLine: 5,
      endLine: 10,
      contentHash: hashNormalizedLineText("slice"),
      headSha,
      tool: "readWorkspaceFile",
    });

    expect(ledger.covers("src/a.ts", 6, 8)).toBe(true);
    expect(ledger.covers("src/a.ts", 5, 10)).toBe(true);
    expect(ledger.covers("src/a.ts", 4, 8)).toBe(false);
    expect(ledger.covers("src/a.ts", 6, 11)).toBe(false);
    expect(ledger.covers("src/b.ts", 6, 8)).toBe(false);
  });

  it("rejects coverage when headSha mismatches", () => {
    const ledger = createEvidenceLedger(headSha);
    ledger.record({
      path: "src/a.ts",
      startLine: 1,
      endLine: 3,
      contentHash: hashNormalizedLineText("slice"),
      headSha,
      tool: "readWorkspaceFile",
    });

    const otherLedger = createEvidenceLedger("b".repeat(40));
    otherLedger.record({
      path: "src/a.ts",
      startLine: 1,
      endLine: 3,
      contentHash: hashNormalizedLineText("slice"),
      headSha: "b".repeat(40),
      tool: "readWorkspaceFile",
    });

    expect(ledger.covers("src/a.ts", 2, 2)).toBe(true);
    expect(otherLedger.covers("src/a.ts", 2, 2)).toBe(true);
    expect(ledger.snapshot()).toHaveLength(1);
    expect(ledger.snapshot()[0]?.headSha).toBe(headSha);
  });

  it("returns an immutable snapshot of recorded reads", () => {
    const ledger = createEvidenceLedger(headSha);
    ledger.record({
      path: "src/a.ts",
      startLine: 1,
      endLine: 1,
      contentHash: hashNormalizedLineText("x"),
      headSha,
      tool: "readWorkspaceFile",
    });

    const snapshot = ledger.snapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]?.tool).toBe("readWorkspaceFile");
  });

  it("treats an in-checkout changed file as unread until delivered line ranges are recorded", () => {
    const ledger = createEvidenceLedger(headSha);
    const changedFiles = [
      { path: "src/a.ts", status: "modified" },
      { path: "src/gone.ts", status: "deleted" },
      { path: "src/missing.ts", status: "modified" },
    ];
    const isPathInCheckout = (path: string) => path !== "src/missing.ts";
    expect(unreadChangedPaths({ ledgers: [ledger], changedFiles, isPathInCheckout })).toEqual([
      "src/a.ts",
    ]);
    ledger.noteOpened("src/a.ts");
    expect(unreadChangedPaths({ ledgers: [ledger], changedFiles, isPathInCheckout })).toEqual([
      "src/a.ts",
    ]);
    ledger.record({
      path: "src/a.ts",
      startLine: 1,
      endLine: 3,
      contentHash: hashNormalizedLineText("delivered"),
      headSha,
      tool: "readWorkspaceFile",
    });
    expect(unreadChangedPaths({ ledgers: [ledger], changedFiles, isPathInCheckout })).toEqual([]);
  });

  it("treats a dot-slash delivered read as the normalized changed path", () => {
    const ledger = createEvidenceLedger(headSha);
    ledger.noteOpened("./src/a.ts");
    expect(
      unreadChangedPaths({
        ledgers: [ledger],
        changedFiles: [{ path: "src/a.ts", status: "modified" }],
        isPathInCheckout: () => true,
      }),
    ).toEqual(["src/a.ts"]);
    ledger.record({
      path: "./src/a.ts",
      startLine: 1,
      endLine: 2,
      contentHash: hashNormalizedLineText("delivered"),
      headSha,
      tool: "readWorkspaceFile",
    });
    expect(
      unreadChangedPaths({
        ledgers: [ledger],
        changedFiles: [{ path: "src/a.ts", status: "modified" }],
        isPathInCheckout: () => true,
      }),
    ).toEqual([]);
    expect(normalizeEvidencePath("./src/a.ts")).toBe("src/a.ts");
  });

  it("names the first three unread files and counts the rest", () => {
    expect(unreadChangedFilesNote(["a.ts", "b.ts", "c.ts", "d.ts"])).toBe(
      "Unread changed files: a.ts, b.ts, c.ts (+1 more).",
    );
  });

  it("counts a deletion-only available diff and an emptied file as opened", () => {
    const ledger = createEvidenceLedger(headSha);
    recordDeliveredWorkspaceEvidence(
      {
        path: "src/a.ts",
        availability: "available",
        reason: null,
        diff: "@@ -1,1 +1,0 @@\n-old\n",
      },
      { tool: "getWorkspaceDiff", ledger, headSha },
    );
    recordDeliveredWorkspaceEvidence(
      { path: "src/empty.ts", content: "" },
      { tool: "readWorkspaceFile", ledger, headSha },
    );
    expect(ledger.hasOpened("src/a.ts")).toBe(true);
    expect(ledger.hasOpened("src/empty.ts")).toBe(true);
    expect(ledger.covers("src/a.ts", 1, 1)).toBe(false);
  });

  it("rejects unavailable patch placeholders, refused reads, and rename guidance as read evidence", () => {
    const ledger = createEvidenceLedger(headSha);
    const nonEvidence = [
      {
        path: "src/capped.ts",
        availability: "unavailable",
        reason: "patch_byte_cap",
        diff: "[patch omitted: exceeds configured PR patch byte cap]",
      },
      {
        path: "src/missing.ts",
        availability: "unavailable",
        reason: "upstream_patch_missing",
        diff: "",
      },
      {
        path: "src/rename-old.ts",
        availability: "unavailable",
        reason: "rename_previous_path",
        diff: "",
        currentPath: "src/rename-new.ts",
      },
      {
        path: "src/unchanged.ts",
        availability: "unchanged",
        reason: "absent_from_complete_change_set",
        diff: "",
      },
      {
        path: "src/refused.ts",
        refused: true,
        reason: "binary",
        content: "ignored",
      },
      {
        path: "src/no-availability.ts",
        diff: "@@ -1 +1 @@\n+x\n",
      },
    ];

    for (const payload of nonEvidence) {
      recordDeliveredWorkspaceEvidence(payload, { tool: "getWorkspaceDiff", ledger, headSha });
    }

    for (const payload of nonEvidence) {
      expect(ledger.hasOpened(payload.path)).toBe(false);
      expect(ledger.covers(payload.path, 1, 1)).toBe(false);
    }

    expect(
      unreadChangedPaths({
        ledgers: [ledger],
        changedFiles: [{ path: "src/capped.ts", status: "modified" }],
        isPathInCheckout: () => true,
      }),
    ).toEqual(["src/capped.ts"]);

    recordDeliveredWorkspaceEvidence(
      { path: "src/capped.ts", content: "export const ok = true;\n", startLine: 1, endLine: 1 },
      { tool: "readWorkspaceFile", ledger, headSha },
    );
    expect(ledger.hasOpened("src/capped.ts")).toBe(true);
    expect(ledger.covers("src/capped.ts", 1, 1)).toBe(true);
    expect(
      unreadChangedPaths({
        ledgers: [ledger],
        changedFiles: [{ path: "src/capped.ts", status: "modified" }],
        isPathInCheckout: () => true,
      }),
    ).toEqual([]);
  });

  it("records only surviving segments around clamped lines", () => {
    const ledger = createEvidenceLedger(headSha);
    recordDeliveredFileRead(ledger, {
      path: "src/clamped.ts",
      headSha,
      tool: "readWorkspaceFile",
      startLine: 10,
      endLine: 13,
      content: "one\ntwo\nthree\nfour",
      clampedLines: [11],
    });

    expect(ledger.covers("src/clamped.ts", 10, 10)).toBe(true);
    expect(ledger.covers("src/clamped.ts", 11, 11)).toBe(false);
    expect(ledger.covers("src/clamped.ts", 12, 13)).toBe(true);
    expect(ledger.covers("src/clamped.ts", 10, 13)).toBe(false);

    recordDeliveredFileRead(ledger, {
      path: "src/fully-clamped.ts",
      headSha,
      tool: "readWorkspaceFile",
      startLine: 20,
      endLine: 21,
      content: "one\ntwo",
      clampedLines: [20, 21],
    });
    expect(ledger.snapshot().filter((read) => read.path === "src/fully-clamped.ts")).toEqual([]);
  });

  it("keeps indexed coverage equivalent to the snapshot scan across paths", () => {
    const ledger = createEvidenceLedger(headSha);
    for (const [path, startLine] of [
      ["src/a.ts", 1],
      ["src/b.ts", 5],
    ] as const) {
      ledger.record({
        path,
        startLine,
        endLine: startLine + 2,
        contentHash: hashNormalizedLineText(path),
        headSha,
        tool: "readWorkspaceFile",
      });
    }

    for (const [path, startLine, endLine] of [
      ["src/a.ts", 1, 3],
      ["src/a.ts", 2, 4],
      ["src/b.ts", 5, 7],
      ["src/b.ts", 1, 3],
      ["src/missing.ts", 1, 3],
    ] as const) {
      const expected = ledger.snapshot().some((read) => {
        const evidenceStart = read.startLine ?? 1;
        return (
          read.path === path &&
          read.headSha === headSha &&
          evidenceStart <= startLine &&
          (read.endLine ?? evidenceStart) >= endLine
        );
      });
      expect(ledger.covers(path, startLine, endLine)).toBe(expected);
    }
  });

  it("treats a sibling open as read for coverage and unread for covers", () => {
    const security = createEvidenceLedger(headSha);
    const tests = createEvidenceLedger(headSha);
    security.noteOpened("src/a.ts");
    security.record({
      path: "src/a.ts",
      startLine: 1,
      endLine: 2,
      contentHash: hashNormalizedLineText("x"),
      headSha,
      tool: "readWorkspaceFile",
    });
    const changedFiles = [{ path: "src/a.ts", status: "modified" }];
    expect(
      unreadChangedPaths({
        ledgers: [security, tests],
        changedFiles,
        isPathInCheckout: () => true,
      }),
    ).toEqual([]);
    expect(tests.covers("src/a.ts", 1, 2)).toBe(false);
    expect(security.covers("src/a.ts", 1, 2)).toBe(true);
  });

  it("records a seed excerpt that revalidates until the file changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "seed-evidence-"));
    const path = "src/seeded.ts";
    const original = "alpha line\nbeta line\n";
    try {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), original);
      const changedFiles = [{ path, status: "modified" as const }];
      const checkoutPaths = new Set([path]);
      const reader = {
        ...createWritableRepositoryReader(root),
        headSha,
        changedFiles,
        changedFileByPath: new Map(changedFiles.map((file) => [file.path, file])),
        checkoutPaths,
        sortedCheckoutPaths: [path],
        checkoutMode: "full" as const,
        diffIndex: { files: new Map(), truncated: false, listPullRequestFilesIngested: false },
        stats: { truncated: false, totalChanges: 1, fileCount: 1 },
        getBlameForPath: async () => "",
        isPathInCheckout: (candidate: string) => checkoutPaths.has(candidate),
        getCoverage: () =>
          buildCheckoutCoverage({
            checkoutMode: "full",
            checkoutPaths,
            changedFiles,
            stats: { truncated: false },
          }),
        findFiles: async () => ({ paths: [], truncated: false }),
        lookupSymbol: () => [],
        getSymbolIndexStatus: () => ({ available: false as const }),
      };
      const read = createGovernedReviewEvidenceReader(reader, headSha);
      const seed = await buildChangedFileSeed({ reader, headSha, read });
      const ledger = createEvidenceLedger(headSha);
      recordChangedFileSeed(ledger, seed);
      const descriptor = ledger.snapshot()[0]?.descriptor;
      expect(ledger.snapshot()).toMatchObject([
        {
          path,
          tool: "changed_file_seed",
          startLine: 1,
          endLine: 2,
          headSha,
        },
      ]);
      expect(descriptor).toMatchObject({
        version: 1,
        kind: "file_range",
        path,
        startLine: 1,
        endLine: 2,
        headSha,
        contentHash: hashNormalizedLineText("alpha line\nbeta line"),
      });
      expect(
        await revalidateEvidenceDescriptors(createEvidenceLedger(headSha), [descriptor], read),
      ).toBe(true);
      await writeFile(join(root, path), "alpha line\nbeta changed\n");
      expect(
        await revalidateEvidenceDescriptors(createEvidenceLedger(headSha), [descriptor], read),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records seeded diffs and materialized brief context slices into the ledger", async () => {
    const root = await mkdtemp(join(tmpdir(), "brief-slice-evidence-"));
    const path = "src/caller.ts";
    const original = "line one\nline two\nline three\n";
    try {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), original);
      const changedFiles = [{ path, status: "modified" as const }];
      const checkoutPaths = new Set([path]);
      const reader = {
        ...createWritableRepositoryReader(root),
        headSha,
        changedFiles,
        changedFileByPath: new Map(changedFiles.map((file) => [file.path, file])),
        checkoutPaths,
        sortedCheckoutPaths: [path],
        checkoutMode: "full" as const,
        diffIndex: { files: new Map(), truncated: false, listPullRequestFilesIngested: false },
        stats: { truncated: false, totalChanges: 1, fileCount: 1 },
        getDiffForPath: async () => ({
          availability: "available" as const,
          reason: null,
          diff: "@@ -1,2 +1,3 @@\n line one\n+line two\n line three\n",
        }),
        getBlameForPath: async () => "",
        isPathInCheckout: (candidate: string) => checkoutPaths.has(candidate),
        getCoverage: () =>
          buildCheckoutCoverage({
            checkoutMode: "full",
            checkoutPaths,
            changedFiles,
            stats: { truncated: false },
          }),
        findFiles: async () => ({ paths: [], truncated: false }),
        lookupSymbol: () => [],
        getSymbolIndexStatus: () => ({ available: false as const }),
      };
      const read = createGovernedReviewEvidenceReader(reader, headSha);
      const ledger = createEvidenceLedger(headSha);
      recordChangedFileSeed(ledger, {
        files: changedFiles,
        listOmitted: 0,
        diffs: [
          {
            path,
            headSha,
            diff: "@@ -1,2 +1,3 @@\n line one\n+line two\n line three\n",
            truncated: false,
          },
        ],
        excerpts: [],
      });
      expect(ledger.hasOpened(path)).toBe(true);
      expect(ledger.covers(path, 1, 3)).toBe(true);
      expect(ledger.snapshot().some((entry) => entry.tool === "changed_file_diff_seed")).toBe(true);

      const sliceLedger = createEvidenceLedger(headSha);
      recordMaterializedBriefSlices(sliceLedger, [
        {
          path,
          headSha,
          tool: "brief_context_slice",
          startLine: 1,
          endLine: 2,
          why: "Caller lines.",
          content: "line one\nline two",
        },
      ]);
      const descriptor = sliceLedger.snapshot()[0]?.descriptor;
      expect(sliceLedger.covers(path, 1, 2)).toBe(true);
      const revalidateRead = (entry: Parameters<typeof read>[0]) =>
        read({ ...entry, allowLineWindowTruncation: true });
      expect(
        await revalidateEvidenceDescriptors(
          createEvidenceLedger(headSha),
          [descriptor],
          revalidateRead,
        ),
      ).toBe(true);
      await writeFile(join(root, path), "line one\nline mutated\nline three\n");
      expect(
        await revalidateEvidenceDescriptors(
          createEvidenceLedger(headSha),
          [descriptor],
          revalidateRead,
        ),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns no segments and records nothing when startLine exceeds endLine", () => {
    expect(segmentsExcluding(5, 3)).toEqual([]);
    expect(segmentsExcluding(5, 3, [])).toEqual([]);
    const ledger = createEvidenceLedger(headSha);
    recordDeliveredFileRead(ledger, {
      path: "src/a.ts",
      headSha,
      tool: "readWorkspaceFile",
      startLine: 5,
      endLine: 3,
      content: "line",
    });
    expect(ledger.snapshot()).toEqual([]);
  });
});
