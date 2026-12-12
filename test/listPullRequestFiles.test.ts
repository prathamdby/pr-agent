import { describe, expect, it, vi } from "vitest";
import {
  isPullRequestOpenAndUnmerged,
  listPullRequestFilesPaginated,
  type PullRequestForFileList,
} from "../src/github/listPullRequestFiles.ts";
import type { installationOctokit } from "../src/github/appAuth.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";

function makeOctokitStub(pullsListFiles: ReturnType<typeof vi.fn>) {
  return {
    rest: {
      pulls: {
        listFiles: pullsListFiles,
      },
    },
    paginate: async (
      route: (params: { page?: number; per_page?: number }) => Promise<{ data: unknown }>,
      params: { page?: number; per_page?: number },
      map: (response: { data: unknown }, done: () => void) => unknown,
    ) => {
      const perPage = params.per_page ?? 100;
      const items: unknown[] = [];
      for (let page = 1; page <= 20; page += 1) {
        let stop = false;
        const response = await route({ ...params, page });
        const data = response.data;
        const pageItems = await map({ ...response, data }, () => {
          stop = true;
        });
        if (Array.isArray(pageItems)) items.push(...pageItems);
        const length = Array.isArray(data) ? data.length : 0;
        if (stop || length === 0 || length < perPage) break;
      }
      return items;
    },
  } as unknown as ReturnType<typeof installationOctokit>;
}

describe("listPullRequestFilesPaginated", () => {
  it("paginates past a stale prefetched changed_files count", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      filename: `a${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@a${i}`,
    }));
    const page2 = Array.from({ length: 50 }, (_, i) => ({
      filename: `b${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@b${i}`,
    }));
    const pullsListFiles = vi
      .fn()
      .mockResolvedValueOnce({ data: page1 })
      .mockResolvedValueOnce({ data: page2 });

    const out = await listPullRequestFilesPaginated(
      makeOctokitStub(pullsListFiles),
      "o",
      "r",
      3,
      { maxPrFilesListed: 300, maxPrFilesPatchBytes: 500_000 },
      {
        additions: 50,
        deletions: 0,
        title: "",
        body: null,
        changed_files: 50,
      },
    );

    expect(pullsListFiles).toHaveBeenCalledTimes(2);
    expect(out.files).toHaveLength(150);
    expect(out.truncated).toBe(false);
    expect(out.omittedCountLowerBound).toBe(0);
    expect(out.warning).toBeUndefined();
  });

  it("marks the file list truncated and warns when changed_files exceeds the listing cap", async () => {
    const page = Array.from({ length: 3 }, (_, i) => ({
      filename: `capped${i}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@capped${i}`,
    }));
    const pullsListFiles = vi.fn().mockResolvedValue({ data: page });

    const out = await listPullRequestFilesPaginated(
      makeOctokitStub(pullsListFiles),
      "o",
      "r",
      3,
      { maxPrFilesListed: 2, maxPrFilesPatchBytes: 500_000 },
      {
        additions: 5,
        deletions: 0,
        title: "",
        body: null,
        changed_files: 5,
      },
    );

    expect(out.files).toHaveLength(2);
    expect(out.truncated).toBe(true);
    expect(out.omittedCountLowerBound).toBe(3);
    expect(out.warning).toContain("Change set truncated to 2 files (3 omitted).");
  });

  it("treats patch-byte caps as provenance by omitting later patches and warning", async () => {
    const pullsListFiles = vi.fn().mockResolvedValue({
      data: [
        {
          filename: "kept.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: "aa",
        },
        {
          filename: "omitted.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: "bbbb",
        },
      ],
    });

    const out = await listPullRequestFilesPaginated(
      makeOctokitStub(pullsListFiles),
      "o",
      "r",
      3,
      { maxPrFilesListed: 300, maxPrFilesPatchBytes: 2 },
      {
        additions: 2,
        deletions: 0,
        title: "",
        body: null,
        changed_files: 2,
      },
    );

    expect(out.truncated).toBe(false);
    expect(out.files[0]?.patch).toBe("aa");
    expect(out.files[1]?.patch).toBeUndefined();
    expect(out.files[1]?.patchOmitted).toBe(true);
    expect(out.warning).toContain("Unified diff patches omitted for 1 file(s) after 2 byte cap.");
  });

  it("retains later affordable patches after an oversized patch without latching the budget", async () => {
    const largePatch = "x".repeat(500_001);
    const smallPatch = "@@ -1 +1 @@\n+ok\n";
    const pullsListFiles = vi.fn().mockResolvedValue({
      data: [
        {
          filename: "first.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: "aa",
        },
        {
          filename: "large.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: largePatch,
        },
        {
          filename: "small.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: smallPatch,
        },
      ],
    });

    const out = await listPullRequestFilesPaginated(
      makeOctokitStub(pullsListFiles),
      "o",
      "r",
      3,
      { maxPrFilesListed: 300, maxPrFilesPatchBytes: 500_000 },
      { additions: 3, deletions: 0, title: "", body: null, changed_files: 3 },
    );

    expect(out.files[0]?.patch).toBe("aa");
    expect(out.files[0]?.patchOmitted).toBeUndefined();
    expect(out.files[1]?.patch).toBeUndefined();
    expect(out.files[1]?.patchOmitted).toBe(true);
    expect(out.files[2]?.patch).toBe(smallPatch);
    expect(out.files[2]?.patchOmitted).toBeUndefined();
    expect(out.warning).toContain(
      "Unified diff patches omitted for 1 file(s) after 500000 byte cap.",
    );
  });

  it("enforces exact UTF-8 byte caps across pages while keeping upstream-missing patches distinct", async () => {
    const page1 = [
      {
        filename: "first-oversized.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: "1234567",
      },
      {
        filename: "binary.bin",
        status: "modified",
        additions: 0,
        deletions: 0,
        changes: 0,
      },
      {
        filename: "utf8-exact.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: "éé",
      },
      ...Array.from({ length: 97 }, (_, i) => ({
        filename: `empty-${i}.bin`,
        status: "modified",
        additions: 0,
        deletions: 0,
        changes: 0,
      })),
    ];
    const page2 = [
      {
        filename: "too-big-utf8.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: "éé",
      },
      {
        filename: "exact-remainder.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: "ab",
      },
    ];
    const pullsListFiles = vi
      .fn()
      .mockResolvedValueOnce({ data: page1 })
      .mockResolvedValueOnce({ data: page2 });

    const out = await listPullRequestFilesPaginated(
      makeOctokitStub(pullsListFiles),
      "o",
      "r",
      4,
      { maxPrFilesListed: 300, maxPrFilesPatchBytes: 6 },
      { additions: 4, deletions: 0, title: "", body: null, changed_files: 102 },
    );

    const byName = new Map(out.files.map((file) => [file.filename, file]));
    expect(byName.get("first-oversized.ts")?.patchOmitted).toBe(true);
    expect(byName.get("binary.bin")?.patch).toBeUndefined();
    expect(byName.get("binary.bin")?.patchOmitted).toBeUndefined();
    expect(byName.get("utf8-exact.ts")?.patch).toBe("éé");
    expect(byName.get("too-big-utf8.ts")?.patchOmitted).toBe(true);
    expect(byName.get("exact-remainder.ts")?.patch).toBe("ab");
    const totalRetainedBytes = out.files.reduce(
      (sum, file) => sum + (file.patch ? Buffer.byteLength(file.patch, "utf8") : 0),
      0,
    );
    expect(totalRetainedBytes).toBe(6);
    expect(out.warning).toContain("Unified diff patches omitted for 2 file(s) after 6 byte cap.");
  });
});

describe("isPullRequestOpenAndUnmerged", () => {
  const base: PullRequestForFileList = {
    title: "",
    body: null,
    additions: 0,
    deletions: 0,
    changed_files: 0,
    state: "open",
    merged: false,
    merged_at: null,
  };

  it.each([
    ["complete open and unmerged state", base, true],
    ["missing state", { ...base, state: undefined }, false],
    ["missing merged flag", { ...base, merged: undefined }, false],
    ["missing merged timestamp", { ...base, merged_at: undefined }, false],
    ["open but merged", { ...base, merged: true }, false],
    ["open with a merge timestamp", { ...base, merged_at: "2026-01-01T00:00:00Z" }, false],
    ["closed and unmerged", { ...base, state: "closed" }, false],
  ] as const)("fails closed for %s", (_label, pullRequest, expected) => {
    expect(isPullRequestOpenAndUnmerged(pullRequest)).toBe(expected);
  });

  it("keeps the fake surface default write-eligible", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });

    expect(isPullRequestOpenAndUnmerged((await fake.surface.getHead()).pullRequest)).toBe(true);
  });
});
