import { ChildProcess, execFile as execFileCb, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListPullRequestFilesResult } from "../src/github/listPullRequestFiles.ts";
import {
  isAllowlistedPolicyPath,
  LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB,
} from "../src/settings/index.ts";
import { AppError, isAppError, serializeAppError } from "../src/errors/appError.ts";
import { classifyFailure } from "../src/errors/classifiedFailure.ts";
import { retryDispositionFor } from "../src/agentWork/retryPolicy.ts";
import { annotateExecution, initTraces, startWorkTrace } from "../src/traces/recorder.ts";
import {
  cleanupStaleLocalPrWorkspaces,
  workspaceCheckoutProperties,
} from "../src/prWorkspace/localPrWorkspace.ts";
import { runGitProcess } from "../src/prWorkspace/gitProcess.ts";
import {
  assertObjectStoreWithinCap,
  enforceObjectStoreByteCap,
  objectStoreAllocatedBytes as scanObjectStoreAllocatedBytes,
  READONLY_WORKSPACE_ROOT_PREFIX,
  sweepStaleOwnedWorkspaces,
} from "../src/prWorkspace/workspaceResource.ts";
import {
  clearBasePolicySnapshotCache,
  readBasePolicySnapshot,
} from "../src/prWorkspace/policySnapshot.ts";
import { makeTestConfig } from "./helpers/config.ts";

const credentialHooks = { failAfterWrite: false };
const allocatedWorkspaceRoots: string[] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock("../src/prWorkspace/workspaceResource.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/prWorkspace/workspaceResource.ts")>();
  return {
    ...actual,
    async createGitCredentials(rootDir: string, token: string) {
      allocatedWorkspaceRoots.push(rootDir);
      const created = await actual.createGitCredentials(rootDir, token);
      if (credentialHooks.failAfterWrite) {
        throw new Error("injected credential setup failure");
      }
      return created;
    },
  };
});

afterEach(() => {
  credentialHooks.failAfterWrite = false;
  allocatedWorkspaceRoots.length = 0;
});
import {
  prepareLocalPrWorkspace,
  workspaceCheckoutTelemetryFromError,
} from "../src/prWorkspace/localPrWorkspace.ts";
import { buildWorkspaceTools } from "../src/agent/tools/workspaceToolset.ts";
import { createEvidenceLedger } from "../src/review/evidenceLedger.ts";
import {
  assertWorkspacePath,
  buildCheckoutCoverage,
  gitGrepWorkspace,
  runWorkspaceGit,
} from "../src/prWorkspace/repositoryReader.ts";
import * as symbolIndexModule from "../src/prWorkspace/workspaceSearch.ts";

const execFile = promisify(execFileCb);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd });
  return stdout.trim();
}

async function expectAllocatedWorkspaceRootsRemoved() {
  expect(allocatedWorkspaceRoots).not.toEqual([]);
  await Promise.all(
    allocatedWorkspaceRoots.map((rootDir) =>
      expect(stat(rootDir)).rejects.toMatchObject({ code: "ENOENT" }),
    ),
  );
}

async function objectStoreAllocatedBytes(objectsDir: string) {
  const entries = await readdir(objectsDir, { withFileTypes: true }).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return null;
    }
    throw error;
  });
  if (entries == null) return 0;
  let total = 0;
  for (const entry of entries) {
    const full = join(objectsDir, entry.name);
    if (entry.isDirectory()) {
      total += await objectStoreAllocatedBytes(full);
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await lstat(full).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return null;
      }
      throw error;
    });
    if (info == null) continue;
    total += info.blocks > 0 ? info.blocks * 512 : info.size;
  }
  return total;
}

function watchWorkspaceObjectStores(objectsDirForRoot: (rootDir: string) => string) {
  let highWater = 0;
  let stopped = false;
  const loop = (async () => {
    while (true) {
      if (stopped) break;
      for (const rootDir of allocatedWorkspaceRoots) {
        const bytes = await objectStoreAllocatedBytes(objectsDirForRoot(rootDir)).catch(() => 0);
        highWater = Math.max(highWater, bytes);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
  })();
  return {
    highWater: () => highWater,
    stop: async () => {
      stopped = true;
      await loop;
    },
  };
}

let throttledUploadPackExecPath: string | null = null;

function getThrottledUploadPackExecPath(): string {
  if (throttledUploadPackExecPath != null) return throttledUploadPackExecPath;
  const realExecPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
  const dir = mkdtempSync(join(tmpdir(), "workspace-git-exec-"));
  for (const entry of readdirSync(realExecPath)) {
    if (entry === "git-upload-pack") continue;
    symlinkSync(join(realExecPath, entry), join(dir, entry));
  }
  const uploadPack = join(realExecPath, "git-upload-pack");
  const script = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const child = spawn(${JSON.stringify(uploadPack)}, process.argv.slice(2), {
  stdio: ["inherit", "pipe", "inherit"],
});
const bytesPerSecond = 16 * 1024 * 1024;
let start = 0;
let sent = 0;
const stop = () => {
  child.kill("SIGTERM");
  process.exit(0);
};
process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") stop();
});
child.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
(async () => {
  for await (const chunk of child.stdout) {
    if (start === 0) start = performance.now();
    sent += chunk.length;
    const wait = start + (sent / bytesPerSecond) * 1000 - performance.now();
    if (wait > 1) await new Promise((resolve) => setTimeout(resolve, wait));
    if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
  }
})().catch((error) => {
  if (error.code !== "EPIPE") {
    console.error(error);
    process.exitCode = 1;
  }
});
`;
  writeFileSync(join(dir, "git-upload-pack"), script, { mode: 0o755 });
  throttledUploadPackExecPath = dir;
  return dir;
}

async function withThrottledGitUploadPack<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.GIT_EXEC_PATH;
  process.env.GIT_EXEC_PATH = getThrottledUploadPackExecPath();
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.GIT_EXEC_PATH;
    else process.env.GIT_EXEC_PATH = previous;
  }
}

const largeBlobFixtures = new Map<string, Promise<LargeBlobFixture>>();

afterAll(async () => {
  if (throttledUploadPackExecPath != null) {
    rmSync(throttledUploadPackExecPath, { recursive: true, force: true });
    throttledUploadPackExecPath = null;
  }
  await Promise.all(
    [...largeBlobFixtures.values()].map(async (pending) => {
      const fixture = await pending;
      await rm(fixture.root, { recursive: true, force: true });
    }),
  );
  largeBlobFixtures.clear();
});

type LargeBlobFixture = {
  readonly root: string;
  readonly repo: string;
  readonly remote: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly prFiles: ListPullRequestFilesResult;
};

function getLargeBlobPrFixture(options: {
  readonly payloadBytes: number;
  readonly largeInBase: boolean;
}): Promise<LargeBlobFixture> {
  const key = `${options.payloadBytes}:${String(options.largeInBase)}`;
  const existing = largeBlobFixtures.get(key);
  if (existing) return existing;
  const pending = mkdtemp(join(tmpdir(), "workspace-large-fixture-")).then((root) =>
    makeLargeBlobPrFixture(root, options),
  );
  largeBlobFixtures.set(key, pending);
  return pending;
}

async function makeLargeBlobPrFixture(
  root: string,
  options: { readonly payloadBytes: number; readonly largeInBase: boolean },
): Promise<LargeBlobFixture> {
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  await git(root, ["init", repo]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, "src.txt"), "one\n");
  if (options.largeInBase)
    await writeFile(join(repo, "huge.bin"), randomBytes(options.payloadBytes));
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "base"]);
  const baseSha = await git(repo, ["rev-parse", "HEAD"]);

  if (!options.largeInBase) {
    await writeFile(join(repo, "huge.bin"), randomBytes(options.payloadBytes));
  }
  await writeFile(join(repo, "src.txt"), "one\ntwo\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "head"]);
  const headSha = await git(repo, ["rev-parse", "HEAD"]);

  await git(root, ["init", "--bare", remote]);
  await git(remote, ["config", "uploadpack.allowFilter", "true"]);
  await git(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  await git(repo, ["remote", "add", "origin", remote]);
  await git(repo, ["push", "origin", "HEAD:refs/pull/1/head"]);

  return {
    root,
    repo,
    remote,
    baseSha,
    headSha,
    prFiles: await buildPrFilesFromRepo(repo, baseSha, headSha),
  };
}

async function buildPrFilesFromRepo(
  repo: string,
  baseSha: string,
  headSha: string,
): Promise<ListPullRequestFilesResult> {
  const nameStatus = await git(repo, [
    "diff",
    "--name-status",
    "--find-renames",
    `${baseSha}..${headSha}`,
  ]);
  const files: Array<ListPullRequestFilesResult["files"][number]> = [];
  let totalChanges = 0;

  for (const line of nameStatus.split("\n")) {
    if (!line.trim()) continue;
    const [rawStatus, firstPath, secondPath] = line.split("\t");
    const code = rawStatus?.[0] ?? "";
    let filename = firstPath ?? "";
    let previousFilename: string | undefined;
    let status = "modified";

    if (code === "R" && firstPath && secondPath) {
      status = "renamed";
      previousFilename = firstPath;
      filename = secondPath;
    } else if (code === "A") {
      status = "added";
    } else if (code === "D") {
      status = "removed";
    } else if (code === "M") {
      status = "modified";
    }

    const patch = await git(repo, ["diff", `${baseSha}..${headSha}`, "--", filename]).catch(
      () => "",
    );
    const numstatLine = await git(repo, [
      "diff",
      "--numstat",
      `${baseSha}..${headSha}`,
      "--",
      filename,
    ]).catch(() => "0\t0");
    const [addedRaw, deletedRaw] = numstatLine.split("\t");
    const additions = Number(addedRaw) || 0;
    const deletions = Number(deletedRaw) || 0;
    const changes = additions + deletions;
    totalChanges += changes;

    files.push({
      filename,
      status,
      additions,
      deletions,
      changes,
      ...(previousFilename ? { previousFilename } : {}),
      ...(patch ? { patch } : {}),
    });
  }

  return { files, truncated: false, omittedCountLowerBound: 0, totalChanges };
}

describe("local PR workspace", () => {
  it("buildCheckoutCoverage reflects sparse mode and truncation stats", () => {
    const sparseCoverage = buildCheckoutCoverage({
      checkoutMode: "sparse",
      checkoutPaths: new Set(["src/a.ts", "src/b.ts"]),
      changedFiles: [{ path: "src/a.ts" }, { path: "src/b.ts" }, { path: "src/c.ts" }],
      stats: { truncated: true, warning: "file list capped" },
      searchTruncated: true,
    });
    expect(sparseCoverage).toEqual({
      mode: "sparse",
      pathsInCheckout: 2,
      changedFileCount: 3,
      changeSetTruncated: true,
      searchTruncated: true,
      warning: "file list capped",
    });

    const fullCoverage = buildCheckoutCoverage({
      checkoutMode: "full",
      checkoutPaths: new Set(["src/a.ts", "lib/b.ts", "README.md"]),
      changedFiles: [{ path: "src/a.ts" }],
      stats: { truncated: false },
    });
    expect(fullCoverage).toEqual({
      mode: "full",
      pathsInCheckout: 3,
      changedFileCount: 1,
      changeSetTruncated: false,
    });
  });

  it("uses full checkout below the repo size cap and sparse checkout above it", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-test-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await writeFile(join(repo, "src.txt"), "one\n");
      await writeFile(join(repo, "delete.txt"), "gone\n");
      await writeFile(join(repo, "support.txt"), "helper\n");
      await symlink("support.txt", join(repo, "support-link.txt"));
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "base"]);
      const baseSha = await git(repo, ["rev-parse", "HEAD"]);

      await writeFile(join(repo, "src.txt"), "one\ntwo\n");
      await git(repo, ["mv", "delete.txt", "renamed.txt"]);
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);

      await git(root, ["init", "--bare", remote]);
      await git(repo, ["remote", "add", "origin", remote]);
      await git(repo, ["push", "origin", "HEAD:refs/pull/1/head"]);

      const prFiles = await buildPrFilesFromRepo(repo, baseSha, headSha);
      const mappedFiles = {
        ...prFiles,
        files: [
          ...prFiles.files,
          {
            filename: ".pr-agent/from-rename.mdc",
            status: "renamed",
            additions: 1,
            deletions: 0,
            changes: 1,
          },
          {
            filename: ".pr-agent/from-copy.mdc",
            status: "copied",
            additions: 1,
            deletions: 0,
            changes: 1,
          },
        ],
      };
      const fullWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles: mappedFiles,
        repositorySizeKb: LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB,
        remoteUrlOverride: remote,
      });
      try {
        expect(fullWorkspace.reader.checkoutMode).toBe("full");
        expect(fullWorkspace.reader.changedFiles.map((file) => file.path).toSorted()).toEqual([
          ".pr-agent/from-copy.mdc",
          ".pr-agent/from-rename.mdc",
          "renamed.txt",
          "src.txt",
        ]);
        expect(
          fullWorkspace.reader.changedFiles.find(
            (file) => file.path === ".pr-agent/from-rename.mdc",
          ),
        ).toEqual({ path: ".pr-agent/from-rename.mdc", status: "renamed" });
        expect(
          fullWorkspace.reader.changedFiles.find((file) => file.path === ".pr-agent/from-copy.mdc"),
        ).toEqual({ path: ".pr-agent/from-copy.mdc", status: "copied" });
        expect(
          fullWorkspace.reader.changedFiles.find((file) => file.path === "renamed.txt"),
        ).toMatchObject({
          status: "renamed",
          oldPath: "delete.txt",
        });
        expect(fullWorkspace.reader.changedFileByPath.get("renamed.txt")).toMatchObject({
          status: "renamed",
          oldPath: "delete.txt",
        });
        expect(await readFile(join(fullWorkspace.agentCwd, "src.txt"), "utf8")).toContain("two");
        expect(fullWorkspace.reader.checkoutPaths.has("support.txt")).toBe(true);
        expect(fullWorkspace.reader.sortedCheckoutPaths).toEqual(
          [...fullWorkspace.reader.checkoutPaths].toSorted(),
        );
        expect(await readFile(join(fullWorkspace.agentCwd, "support.txt"), "utf8")).toContain(
          "helper",
        );
        await expect(
          readFile(join(fullWorkspace.agentCwd, "support-link.txt"), "utf8"),
        ).rejects.toThrow();
        await expect(
          writeFile(join(fullWorkspace.agentCwd, "src.txt"), "mutate"),
        ).rejects.toThrow();
        expect(await fullWorkspace.reader.getBlameForPath("src.txt")).toContain("src.txt");
        expect(fullWorkspace.reader.diffIndex.listPullRequestFilesIngested).toBe(true);
        expect(
          fullWorkspace.reader.diffIndex.files.get("src.txt")?.commentableRightLineRanges.length,
        ).toBeGreaterThan(0);
        const fullPartialCloneFilter = await git(root, [
          "--git-dir",
          fullWorkspace.privateGitDir,
          "config",
          "--get",
          "remote.origin.partialclonefilter",
        ]).catch(() => "");
        expect(fullPartialCloneFilter).toBe("");
        expect(() => assertWorkspacePath(fullWorkspace.agentCwd, "../escape")).toThrow(/traversal/);
        expect(assertWorkspacePath(fullWorkspace.agentCwd, "..\\escape")).toBe(
          join(fullWorkspace.agentCwd, "..\\escape"),
        );
        expect(assertWorkspacePath(fullWorkspace.agentCwd, "\\etc\\passwd")).toBe(
          join(fullWorkspace.agentCwd, "\\etc\\passwd"),
        );
        expect(fullWorkspace.reader.getCoverage()).toMatchObject({
          mode: "full",
          changeSetTruncated: false,
        });
      } finally {
        await fullWorkspace.cleanup();
      }

      const noSizeWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        expect(noSizeWorkspace.reader.checkoutMode).toBe("full");
        expect(noSizeWorkspace.reader.checkoutPaths.has("support.txt")).toBe(true);
      } finally {
        await noSizeWorkspace.cleanup();
      }

      const sparseWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        repositorySizeKb: LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB + 1,
        remoteUrlOverride: remote,
      });
      try {
        expect(sparseWorkspace.reader.checkoutMode).toBe("sparse");
        const sparsePartialCloneFilter = await git(root, [
          "--git-dir",
          sparseWorkspace.privateGitDir,
          "config",
          "--get",
          "remote.origin.partialclonefilter",
        ]);
        expect(sparsePartialCloneFilter).toBe("blob:none");
        expect(await readFile(join(sparseWorkspace.agentCwd, "src.txt"), "utf8")).toContain("two");
        expect(await readFile(join(sparseWorkspace.agentCwd, "renamed.txt"), "utf8")).toContain(
          "gone",
        );
        expect(sparseWorkspace.reader.checkoutPaths.has("support.txt")).toBe(false);
        await expect(
          readFile(join(sparseWorkspace.agentCwd, "support.txt"), "utf8"),
        ).rejects.toThrow();
        expect(await sparseWorkspace.reader.getBlameForPath("support.txt")).toBe("");
        expect(sparseWorkspace.reader.getCoverage()).toMatchObject({
          mode: "sparse",
          changeSetTruncated: false,
        });
        expect(sparseWorkspace.reader.getCoverage().pathsInCheckout).toBe(
          sparseWorkspace.reader.checkoutPaths.size,
        );
      } finally {
        await sparseWorkspace.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("terminates oversized full fetches at the byte ceiling and cleans up the workspace", async () => {
    const payloadBytes = 16 * 1024 * 1024;
    const capBytes = 1024 * 1024;
    const fixture = await getLargeBlobPrFixture({ payloadBytes, largeInBase: false });
    const watcher = watchWorkspaceObjectStores((rootDir) => join(rootDir, "private", "objects"));
    let error: AppError;
    try {
      error = appErrorOf(
        await rejectionOf(
          withThrottledGitUploadPack(() =>
            prepareLocalPrWorkspace({
              owner: "owner",
              repo: "repo",
              prNumber: 1,
              headSha: fixture.headSha,
              installationToken: "unused",
              prFiles: fixture.prFiles,
              remoteUrlOverride: fixture.remote,
              maxFetchBytes: capBytes,
            }),
          ),
        ),
      );
    } finally {
      await watcher.stop();
    }

    expect(error.code).toBe("pr_workspace.fetch_too_large");
    expect(watcher.highWater()).toBeGreaterThan(0);
    expect(watcher.highWater()).toBeLessThan(8 * 1024 * 1024);
    expect(watcher.highWater()).toBeLessThan(payloadBytes / 2);
    expect(workspaceCheckoutTelemetryFromError(error)).toMatchObject({
      mode: "sparse_fallback",
      fallbackReason: "fetch_too_large",
      fetchAttempts: [
        { checkoutMode: "full", outcome: "failed", errorCode: "pr_workspace.fetch_too_large" },
        { checkoutMode: "sparse", outcome: "failed", errorCode: "pr_workspace.fetch_too_large" },
      ],
    });
    expect(retryDispositionFor(error)).toBe("terminal");
    fetchProof.fullFetchByteCap = {
      transport: "local-path",
      payloadBytes,
      capBytes,
      highWaterBytes: watcher.highWater(),
      errorCode: error.code,
      telemetry: workspaceCheckoutTelemetryFromError(error),
    };
    await expectAllocatedWorkspaceRootsRemoved();
  });

  it("uses sparse fallback when a full fetch crosses the byte ceiling for unselected blobs", async () => {
    const fixture = await getLargeBlobPrFixture({
      payloadBytes: 16 * 1024 * 1024,
      largeInBase: true,
    });
    const workspace = await prepareLocalPrWorkspace({
      owner: "owner",
      repo: "repo",
      prNumber: 1,
      headSha: fixture.headSha,
      installationToken: "unused",
      prFiles: fixture.prFiles,
      remoteUrlOverride: fixture.remote,
      maxFetchBytes: 1024 * 1024,
    });
    try {
      expect(workspace.checkoutTelemetry).toMatchObject({
        mode: "sparse_fallback",
        fallbackReason: "fetch_too_large",
        fetchAttempts: [
          { checkoutMode: "full", outcome: "failed", errorCode: "pr_workspace.fetch_too_large" },
          { checkoutMode: "sparse", outcome: "succeeded" },
        ],
      });
      expect(workspace.reader.checkoutMode).toBe("sparse");
      expect(await readFile(join(workspace.agentCwd, "src.txt"), "utf8")).toContain("two");
      await expect(readFile(join(workspace.agentCwd, "huge.bin"))).rejects.toThrow();
      expect(workspace.reader.checkoutPaths.has("huge.bin")).toBe(false);
      fetchProof.fullCapSparseFallback = {
        telemetry: workspace.checkoutTelemetry,
        coverage: workspace.reader.getCoverage(),
      };
    } finally {
      await workspace.cleanup();
    }
  });

  it("rejects unrepresentable changed paths before fetching instead of attempting full or sparse fallback", async () => {
    const fixture = await getLargeBlobPrFixture({
      payloadBytes: 16 * 1024 * 1024,
      largeInBase: true,
    });
    const prFiles: ListPullRequestFilesResult = {
      ...fixture.prFiles,
      files: [
        ...fixture.prFiles.files,
        {
          filename: "line\nbreak",
          status: "added",
          additions: 1,
          deletions: 0,
          changes: 1,
        },
      ],
    };
    const error = appErrorOf(
      await rejectionOf(
        prepareLocalPrWorkspace({
          owner: "owner",
          repo: "repo",
          prNumber: 1,
          headSha: fixture.headSha,
          installationToken: "unused",
          prFiles,
          remoteUrlOverride: fixture.remote,
          maxFetchBytes: 1024 * 1024,
        }),
      ),
    );
    expect(error.code).toBe("pr_workspace.path_traversal");
    const telemetry = workspaceCheckoutTelemetryFromError(error);
    expect(telemetry).toMatchObject({
      mode: "full",
      fallbackReason: null,
      fetchAttempts: [],
    });
    fetchProof.unrepresentableSparseFallbackRefused = {
      errorCode: error.code,
      telemetry,
    };
    await expectAllocatedWorkspaceRootsRemoved();
  });

  it("materializes every encodable hostile filename byte-exact in a sparse checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-hostile-names-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    const nfcCafe = "café-a".normalize("NFC");
    const nfdCafe = "café-a".normalize("NFD");
    const nfcResume = "résumé-b".normalize("NFC");
    const nfdResume = "résumé-b".normalize("NFD");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await mkdir(join(repo, "back"), { recursive: true });
      await mkdir(join(repo, "dir "), { recursive: true });
      await writeFile(join(repo, "back", "slash"), "decoy slash\n");
      await writeFile(join(repo, "starX"), "decoy star\n");
      await writeFile(join(repo, "qX"), "decoy q\n");
      await writeFile(join(repo, "bra"), "decoy bracket\n");
      await writeFile(join(repo, nfdCafe), "decoy cafe\n");
      await writeFile(join(repo, nfcResume), "decoy resume\n");
      await writeFile(join(repo, "support.txt"), "helper\n");
      await writeFile(join(repo, "gone.txt"), "gone\n");
      await writeFile(join(repo, "src.txt"), "one\n");
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-m", "base"]);

      const headFiles: Readonly<Record<string, string>> = {
        "space ": "space-trail\n",
        "two  ": "two-spaces\n",
        "dir /nested.txt": "nested\n",
        "back\\slash": "backslash-needle\n",
        "endback\\": "endback\n",
        " lead": "lead-space\n",
        "!bang": "bang\n",
        "#hash": "hash\n",
        "cr\rmid": "cr-mid\n",
        "tab\t": "tab\n",
        "star*": "star\n",
        "q?": "q\n",
        "br[a]": "bracket\n",
        [nfcCafe]: "cafe\n",
        [nfdResume]: "resume\n",
      };
      for (const [name, content] of Object.entries(headFiles)) {
        await writeFile(join(repo, name), content);
      }
      await writeFile(join(repo, "src.txt"), "one\ntwo\n");
      await rm(join(repo, "gone.txt"));
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-m", "head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);

      await git(root, ["init", "--bare", remote]);
      await git(remote, ["config", "uploadpack.allowFilter", "true"]);
      await git(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
      await git(repo, ["remote", "add", "origin", remote]);
      await git(repo, ["push", "origin", "HEAD:refs/pull/1/head"]);

      const changedPaths = [...Object.keys(headFiles), "src.txt"];
      const prFiles: ListPullRequestFilesResult = {
        files: [
          ...Object.keys(headFiles).map((filename) => ({
            filename,
            status: "added",
            additions: 1,
            deletions: 0,
            changes: 1,
          })),
          {
            filename: "src.txt",
            status: "modified",
            additions: 1,
            deletions: 0,
            changes: 1,
          },
          {
            filename: "gone.txt",
            status: "removed",
            additions: 0,
            deletions: 1,
            changes: 1,
          },
        ],
        truncated: false,
        omittedCountLowerBound: 0,
        totalChanges: changedPaths.length + 1,
      };
      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        repositorySizeKb: LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB + 1,
        remoteUrlOverride: remote,
      });
      try {
        expect(workspace.reader.checkoutMode).toBe("sparse");
        expect(workspace.checkoutTelemetry).toMatchObject({
          mode: "sparse",
          fallbackReason: null,
        });
        const sortedCheckoutPaths = [...workspace.reader.checkoutPaths].toSorted();
        expect(sortedCheckoutPaths).toEqual([...changedPaths].toSorted());
        fetchProof.hostileSparsePaths = {
          telemetry: workspace.checkoutTelemetry,
          checkoutPaths: sortedCheckoutPaths,
        };

        const evidenceLedger = createEvidenceLedger(headSha);
        const { executors } = buildWorkspaceTools(workspace.reader, {
          evidenceLedger,
          headSha,
        });
        const backslashRead = (await executors.readWorkspaceFile?.({
          path: "back\\slash",
        })) as { path?: string; content?: string };
        expect(backslashRead).toMatchObject({ path: "back\\slash" });
        expect(backslashRead.content).toContain("backslash-needle");
        expect(evidenceLedger.covers("back\\slash", 1, 1)).toBe(true);
        expect(evidenceLedger.covers("back/slash", 1, 1)).toBe(false);
        const decoyRead = (await executors.readWorkspaceFile?.({
          path: "back/slash",
        })) as { refused?: boolean };
        expect(decoyRead).toMatchObject({ refused: true });
        const search = (await executors.searchWorkspace?.({
          query: "backslash-needle",
        })) as { matches: { path: string }[] };
        expect(search.matches.map((match) => match.path)).toEqual(["back\\slash"]);
        const blame = (await executors.getWorkspaceBlame?.({
          path: "back\\slash",
        })) as { path?: string; blame?: string | null };
        expect(blame).toMatchObject({ path: "back\\slash" });
        expect(blame.blame?.length ?? 0).toBeGreaterThan(0);
        const spaceRead = (await executors.readWorkspaceFile?.({
          path: "space ",
        })) as { content?: string };
        expect(spaceRead.content).toContain("space-trail");

        const verification = buildWorkspaceTools({
          profile: "verification",
          reader: workspace.reader,
        });
        const verificationRead = (await verification.executors.readWorkspaceFile({
          path: "back\\slash",
        })) as { path?: string; content?: string };
        expect(verificationRead).toMatchObject({ path: "back\\slash" });
        expect(verificationRead.content).toContain("backslash-needle");
        const verificationSearch = (await verification.executors.searchWorkspace({
          query: "backslash-needle",
        })) as { matches: { path: string }[] };
        expect(verificationSearch.matches.map((match) => match.path)).toEqual(["back\\slash"]);
      } finally {
        await workspace.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects PR changed filenames containing newline or trailing CR instead of falling back to full checkout", async () => {
    const unrepresentableNames = ["line\nbreak", "trail\r"];
    for (const hostileName of unrepresentableNames) {
      const prFiles: ListPullRequestFilesResult = {
        files: [
          {
            filename: hostileName,
            status: "added",
            additions: 1,
            deletions: 0,
            changes: 1,
          },
          {
            filename: "src.txt",
            status: "modified",
            additions: 1,
            deletions: 0,
            changes: 1,
          },
        ],
        truncated: false,
        omittedCountLowerBound: 0,
        totalChanges: 2,
      };
      const error = appErrorOf(
        await rejectionOf(
          prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha: "a".repeat(40),
            installationToken: "unused",
            prFiles,
            repositorySizeKb: LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB + 1,
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.path_traversal");
    }
  });

  it("enforces uncompressed worktree byte and file count caps alongside object store cap", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-worktree-caps-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await writeFile(join(repo, "a.txt"), "A".repeat(4_096));
      await writeFile(join(repo, "b.txt"), "B".repeat(4_096));
      await writeFile(join(repo, "c.txt"), "C".repeat(4_096));
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-m", "init"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);
      await git(root, ["init", "--bare", remote]);
      await git(repo, ["push", remote, "HEAD:refs/pull/1/head"]);

      const prFiles: ListPullRequestFilesResult = {
        files: [{ filename: "a.txt", status: "added", additions: 1, deletions: 0, changes: 1 }],
        truncated: false,
        omittedCountLowerBound: 0,
        totalChanges: 1,
      };

      const byteErr = appErrorOf(
        await rejectionOf(
          prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            installationToken: "unused",
            prFiles,
            remoteUrlOverride: remote,
            maxWorktreeBytes: 2_048,
          }),
        ),
      );
      expect(byteErr.code).toBe("pr_workspace.fetch_too_large");

      const fileErr = appErrorOf(
        await rejectionOf(
          prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            installationToken: "unused",
            prFiles,
            remoteUrlOverride: remote,
            maxWorktreeFiles: 2,
          }),
        ),
      );
      expect(fileErr.code).toBe("pr_workspace.fetch_too_large");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("terminates sparse checkout blob backfill at the byte ceiling", async () => {
    const payloadBytes = 16 * 1024 * 1024;
    const capBytes = 1024 * 1024;
    const fixture = await getLargeBlobPrFixture({ payloadBytes, largeInBase: false });
    const watcher = watchWorkspaceObjectStores((rootDir) => join(rootDir, "private", "objects"));
    let error: AppError;
    try {
      error = appErrorOf(
        await rejectionOf(
          withThrottledGitUploadPack(() =>
            prepareLocalPrWorkspace({
              owner: "owner",
              repo: "repo",
              prNumber: 1,
              headSha: fixture.headSha,
              installationToken: "unused",
              prFiles: fixture.prFiles,
              repositorySizeKb: LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB + 1,
              remoteUrlOverride: fixture.remote,
              maxFetchBytes: capBytes,
            }),
          ),
        ),
      );
    } finally {
      await watcher.stop();
    }

    expect(error.code).toBe("pr_workspace.fetch_too_large");
    expect(error.context).toMatchObject({
      operation: "cat-file",
      signal: "SIGTERM",
      killed: true,
    });
    expect(watcher.highWater()).toBeGreaterThan(0);
    expect(watcher.highWater()).toBeLessThan(8 * 1024 * 1024);
    expect(watcher.highWater()).toBeLessThan(payloadBytes / 2);
    expect(workspaceCheckoutTelemetryFromError(error)).toMatchObject({
      mode: "sparse",
      fallbackReason: null,
      fetchAttempts: [
        {
          checkoutMode: "sparse",
          outcome: "failed",
          errorCode: "pr_workspace.fetch_too_large",
          signal: "SIGTERM",
          killed: true,
        },
      ],
    });
    fetchProof.sparseBackfillByteCap = {
      transport: "local-path",
      payloadBytes,
      capBytes,
      highWaterBytes: watcher.highWater(),
      errorCode: error.code,
      telemetry: workspaceCheckoutTelemetryFromError(error),
    };
    await expectAllocatedWorkspaceRootsRemoved();
  });

  it("counts shared blobs per materialized path before checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-shared-blob-cap-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await writeFile(join(repo, "a.txt"), "a");
      const shared = "S".repeat(4_096);
      await writeFile(join(repo, "b.txt"), shared);
      await writeFile(join(repo, "c.txt"), shared);
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-m", "base"]);
      const baseSha = await git(repo, ["rev-parse", "HEAD"]);
      await writeFile(join(repo, "a.txt"), "aa");
      await git(repo, ["add", "a.txt"]);
      await git(repo, ["commit", "-m", "head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);
      await git(root, ["init", "--bare", remote]);
      await git(repo, ["push", remote, "HEAD:refs/pull/1/head"]);

      const error = appErrorOf(
        await rejectionOf(
          prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            installationToken: "unused",
            prFiles: await buildPrFilesFromRepo(repo, baseSha, headSha),
            remoteUrlOverride: remote,
            maxWorktreeBytes: 8_192,
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.fetch_too_large");
      expect(error.context).toMatchObject({
        worktreeFiles: 3,
        worktreeBytes: 8_194,
        maxWorktreeBytes: 8_192,
      });
      await expectAllocatedWorkspaceRootsRemoved();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds a symbol index for checkout paths and tolerates index build failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-symbol-index-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await writeFile(join(repo, "src.ts"), "export function foo() { return 1; }\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "base"]);
      const baseSha = await git(repo, ["rev-parse", "HEAD"]);

      await writeFile(join(repo, "src.ts"), "export function foo() { return 2; }\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);

      await git(root, ["init", "--bare", remote]);
      await git(repo, ["remote", "add", "origin", remote]);
      await git(repo, ["push", "origin", "HEAD:refs/pull/1/head"]);

      const prFiles = await buildPrFilesFromRepo(repo, baseSha, headSha);
      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        await workspace.reader.whenSymbolIndexReady?.();
        expect(workspace.reader.getSymbolIndexStatus().available).toBe(true);
        expect(workspace.reader.lookupSymbol("foo")).toEqual([
          { path: "src.ts", line: 1, kind: "function" },
        ]);
      } finally {
        await workspace.cleanup();
      }

      let releaseSlowBuild!: () => void;
      let slowBuildSignal: AbortSignal | undefined;
      const slowBuildSpy = vi
        .spyOn(symbolIndexModule, "buildSymbolIndex")
        .mockImplementationOnce(async (_paths, _readFile, options) => {
          slowBuildSignal = options?.signal;
          await new Promise<void>((resolve) => {
            releaseSlowBuild = resolve;
            options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return {
            byName: new Map([["foo", [{ path: "src.ts", line: 1, kind: "function" as const }]]]),
            byPath: new Map([["src.ts", [{ name: "foo", line: 1, kind: "function" as const }]]]),
            symbolCount: 1,
          };
        });
      const asyncWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        expect(asyncWorkspace.reader.getSymbolIndexStatus()).toEqual({
          available: false,
          building: true,
        });
        releaseSlowBuild();
        await asyncWorkspace.reader.whenSymbolIndexReady?.();
        expect(asyncWorkspace.reader.getSymbolIndexStatus()).toEqual({
          available: true,
          symbolCount: 1,
        });
        expect(slowBuildSignal?.aborted).toBe(false);
      } finally {
        slowBuildSpy.mockRestore();
        await asyncWorkspace.cleanup();
      }

      let abortBuildSignal: AbortSignal | undefined;
      let releaseAbortedBuild!: () => void;
      const abortedBuildSpy = vi
        .spyOn(symbolIndexModule, "buildSymbolIndex")
        .mockImplementationOnce(async (_paths, _readFile, options) => {
          abortBuildSignal = options?.signal;
          await new Promise<void>((resolve) => {
            releaseAbortedBuild = resolve;
          });
          return {
            byName: new Map([["foo", [{ path: "src.ts", line: 1, kind: "function" as const }]]]),
            byPath: new Map([["src.ts", [{ name: "foo", line: 1, kind: "function" as const }]]]),
            fileCount: 1,
            symbolCount: 1,
          };
        });
      const abortedWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        let cleanupSettled = false;
        const cleanupPromise = abortedWorkspace.cleanup().then(() => {
          cleanupSettled = true;
        });
        await Promise.resolve();
        expect(abortBuildSignal?.aborted).toBe(true);
        expect(cleanupSettled).toBe(false);
        releaseAbortedBuild();
        await cleanupPromise;
        expect(cleanupSettled).toBe(true);
        expect(await abortedWorkspace.reader.whenSymbolIndexReady?.()).toEqual({
          available: false,
        });
      } finally {
        abortedBuildSpy.mockRestore();
      }

      const skippedSpy = vi.spyOn(symbolIndexModule, "buildSymbolIndex");
      const skippedWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
        includeSymbolIndex: false,
      });
      try {
        expect(skippedSpy).not.toHaveBeenCalled();
        expect(skippedWorkspace.reader.getSymbolIndexStatus()).toEqual({ available: false });
        await skippedWorkspace.reader.whenSymbolIndexReady?.();
        expect(skippedSpy).toHaveBeenCalledTimes(1);
        expect(skippedWorkspace.reader.getSymbolIndexStatus().available).toBe(true);
      } finally {
        skippedSpy.mockRestore();
        await skippedWorkspace.cleanup();
      }

      const buildSpy = vi
        .spyOn(symbolIndexModule, "buildSymbolIndex")
        .mockRejectedValueOnce(new Error("simulated index failure"));
      const failedWorkspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        await failedWorkspace.reader.whenSymbolIndexReady?.();
        expect(failedWorkspace.reader.getSymbolIndexStatus()).toEqual({ available: false });
        expect(failedWorkspace.reader.lookupSymbol("foo")).toEqual([]);
      } finally {
        buildSpy.mockRestore();
        await failedWorkspace.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("skips denied workspace paths in the symbol index", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-symbol-denied-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await mkdir(join(repo, "secrets"), { recursive: true });
      await writeFile(join(repo, "secrets", "config.ts"), "export function secretFn() {}\n");
      await writeFile(join(repo, ".env.ts"), "export const envSecret = 1;\n");
      await writeFile(join(repo, "src.ts"), "export function allowedFn() { return 1; }\n");
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-m", "base"]);
      const baseSha = await git(repo, ["rev-parse", "HEAD"]);
      await writeFile(join(repo, "src.ts"), "export function allowedFn() { return 2; }\n");
      await git(repo, ["add", "src.ts"]);
      await git(repo, ["commit", "-m", "head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);
      await git(root, ["init", "--bare", remote]);
      await git(repo, ["push", remote, "HEAD:refs/pull/1/head"]);

      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles: await buildPrFilesFromRepo(repo, baseSha, headSha),
        remoteUrlOverride: remote,
      });
      try {
        await workspace.reader.whenSymbolIndexReady?.();
        expect(workspace.reader.getSymbolIndexStatus().available).toBe(true);
        expect(workspace.reader.lookupSymbol("allowedFn")).toEqual([
          { path: "src.ts", line: 1, kind: "function" },
        ]);
        expect(workspace.reader.lookupSymbol("secretFn")).toEqual([]);
        expect(workspace.reader.lookupSymbol("envSecret")).toEqual([]);
      } finally {
        await workspace.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases root after injected credential-setup failure", async () => {
    credentialHooks.failAfterWrite = true;
    await expect(
      prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha: "a".repeat(40),
        installationToken: "ghs_INJECTED_CREDENTIAL_FAILURE_TOKEN",
        prFiles: { files: [], truncated: false, omittedCountLowerBound: 0, totalChanges: 0 },
      }),
    ).rejects.toThrow(/injected credential setup failure/);
    await expectAllocatedWorkspaceRootsRemoved();
  });

  it("binds policy files from the base commit and drops paths that are not regular allowlisted files", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-policy-snapshot-"));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      await git(root, ["init", repo]);
      await git(repo, ["config", "user.email", "test@example.com"]);
      await git(repo, ["config", "user.name", "Test"]);
      await mkdir(join(repo, ".pr-agent"));
      await mkdir(join(repo, ".PR-AGENT"));
      await writeFile(join(repo, ".pr-agent", "ok.mdc"), "base rule\n");
      await writeFile(join(repo, ".pr-agent", "big.mdc"), "b".repeat(8193));
      await writeFile(join(repo, "AGENTS.md"), "a".repeat(8973));
      await writeFile(join(repo, "secret-target.txt"), "secret-target-body\n");
      await symlink("../secret-target.txt", join(repo, ".pr-agent", "link.mdc"));
      await writeFile(join(repo, ".PR-AGENT", "x.mdc"), "wrong-case\n");
      await writeFile(join(repo, "src.txt"), "one\n");
      await writeFile(join(root, "odd.txt"), "odd\n");
      const oddBlob = await git(repo, ["hash-object", "-w", join(root, "odd.txt")]);
      await git(repo, ["add", "."]);
      await git(repo, [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${oddBlob},.pr-agent//x.mdc`,
      ]).catch(() => "");
      await git(repo, [
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${oddBlob},.pr-agent\\x.mdc`,
      ]).catch(() => "");
      await git(repo, ["commit", "-m", "base"]);
      const baseSha = await git(repo, ["rev-parse", "HEAD"]);

      await writeFile(join(repo, ".pr-agent", "ok.mdc"), "head rule\n");
      await writeFile(join(repo, "src.txt"), "one\ntwo\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "head"]);
      const headSha = await git(repo, ["rev-parse", "HEAD"]);

      await git(root, ["init", "--bare", remote]);
      await git(remote, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
      await git(repo, ["remote", "add", "origin", remote]);
      await git(repo, ["push", "origin", "HEAD:refs/pull/1/head"]);
      const prFiles = await buildPrFilesFromRepo(repo, baseSha, headSha);

      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        baseSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        expect(workspace.policySnapshot.kind).toBe("ok");
        if (workspace.policySnapshot.kind !== "ok") return;
        expect(workspace.policySnapshot.baseSha).toBe(baseSha);
        const byPath = new Map(
          workspace.policySnapshot.files.map((file) => [file.path, file.body]),
        );
        expect(byPath.get(".pr-agent/ok.mdc")).toBe("base rule\n");
        expect(byPath.get("AGENTS.md")).toHaveLength(8973);
        expect([...byPath.values()].join("\n")).not.toContain("head rule");
        expect([...byPath.values()].join("\n")).not.toContain("secret-target-body");
        expect([...byPath.values()].join("\n")).not.toContain("wrong-case");
        expect(byPath.has(".pr-agent/big.mdc")).toBe(false);
        expect(byPath.has(".pr-agent/link.mdc")).toBe(false);
        expect(byPath.has(".PR-AGENT/x.mdc")).toBe(false);
        expect(byPath.has(".pr-agent//x.mdc")).toBe(false);
        expect(byPath.has(".pr-agent\\x.mdc")).toBe(false);
        expect(workspace.policySnapshot.drops).toEqual(
          expect.arrayContaining([
            { path: ".pr-agent/big.mdc", reason: "over_cap" },
            { path: ".pr-agent/link.mdc", reason: "non_regular_mode" },
          ]),
        );
        expect(await readFile(join(workspace.agentCwd, "src.txt"), "utf8")).toContain("two");
      } finally {
        await workspace.cleanup();
      }

      const missing = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        baseSha: "f".repeat(40),
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        expect(missing.policySnapshot).toEqual({
          kind: "unavailable",
          reason: "fetch_failed",
          baseSha: "f".repeat(40),
        });
        expect(JSON.stringify(missing.policySnapshot)).not.toContain("head rule");
        expect(await readFile(join(missing.agentCwd, ".pr-agent", "ok.mdc"), "utf8")).toBe(
          "head rule\n",
        );
      } finally {
        await missing.cleanup();
      }

      const omitted = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        expect(omitted.policySnapshot).toEqual({
          kind: "unavailable",
          reason: "missing_base_sha",
        });
      } finally {
        await omitted.cleanup();
      }

      const skipped = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        baseSha,
        includePolicySnapshot: false,
        installationToken: "unused",
        prFiles,
        remoteUrlOverride: remote,
      });
      try {
        expect(skipped.policySnapshot).toEqual({ kind: "skipped" });
        let refCheck = false;
        try {
          execFileSync(
            "git",
            [
              "--git-dir",
              skipped.privateGitDir,
              "rev-parse",
              "--verify",
              "refs/pr-agent/policy-base",
            ],
            { encoding: "utf8", stdio: "pipe" },
          );
          refCheck = true;
        } catch {
          refCheck = false;
        }
        expect(refCheck).toBe(false);
      } finally {
        await skipped.cleanup();
      }

      expect(isAllowlistedPolicyPath(".PR-AGENT/x.mdc")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent//x.mdc")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent\\x.mdc")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent/sub/x.mdc")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent/.hidden.mdc")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent/x.MDC")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent/x.mdc ")).toBe(false);
      expect(isAllowlistedPolicyPath("agENTS.md")).toBe(false);
      expect(isAllowlistedPolicyPath(".pr-agent/ok.mdc")).toBe(true);
      expect(isAllowlistedPolicyPath("AGENTS.md")).toBe(true);
      expect(isAllowlistedPolicyPath("CLAUDE.md")).toBe(true);
      expect(isAllowlistedPolicyPath("REVIEW.md")).toBe(true);
      expect(isAllowlistedPolicyPath("review.md")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks an empty allowlist and failed blob reads while cap errors stay fatal", async () => {
    const baseSha = "a".repeat(40);
    const blobSha = "b".repeat(40);
    const tree = `100644 blob ${blobSha}\t.pr-agent/ok.mdc\0`;
    const git = (
      script: (
        command: string,
        args: readonly string[],
        io?: { readonly stdin?: Buffer | string; readonly extraEnv?: Record<string, string> },
      ) => { readonly stdout: string; readonly stdoutBuffer?: Buffer } | Promise<never>,
    ) => {
      return async (
        args: readonly string[],
        _timeoutMs?: number,
        io?: { readonly stdin?: Buffer | string; readonly extraEnv?: Record<string, string> },
      ) => {
        const command = args.includes("fetch")
          ? args.includes("--stdin")
            ? "prefetch"
            : "fetch"
          : args[0] === "cat-file"
            ? args.some((arg) => arg.startsWith("--batch-check"))
              ? "cat-file-check"
              : "cat-file-batch"
            : (args[0] ?? "");
        return script(command, args, io);
      };
    };

    const absentCalls: string[] = [];
    const absent = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 1_000,
      git: git((command) => {
        absentCalls.push(command);
        if (command === "fetch" || command === "ls-tree") return { stdout: "" };
        throw new Error(command);
      }),
    });
    expect(absent).toEqual({ kind: "absent", baseSha });
    expect(absentCalls).toEqual(["fetch", "ls-tree"]);

    const failedFetch = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 1_000,
      git: git((command) => {
        if (command === "fetch") throw new Error("fetch failed");
        throw new Error(command);
      }),
    });
    expect(failedFetch).toEqual({ kind: "unavailable", reason: "fetch_failed", baseSha });

    const capError = () =>
      new AppError({
        domain: "pr_workspace",
        kind: "fetch_too_large",
        message: "object store exceeds cap",
      });
    await expect(
      readBasePolicySnapshot({
        baseSha,
        timeoutMs: 1_000,
        git: git((command) => {
          if (command === "fetch") throw capError();
          throw new Error(command);
        }),
      }),
    ).rejects.toMatchObject({ code: "pr_workspace.fetch_too_large" });
    await expect(
      readBasePolicySnapshot({
        baseSha,
        timeoutMs: 1_000,
        git: git((command) => {
          if (command === "fetch") return { stdout: "" };
          if (command === "ls-tree") return { stdout: tree };
          if (command === "prefetch") throw capError();
          throw new Error(command);
        }),
      }),
    ).rejects.toMatchObject({ code: "pr_workspace.fetch_too_large" });
    await expect(
      readBasePolicySnapshot({
        baseSha,
        timeoutMs: 1_000,
        git: git((command) => {
          if (command === "fetch" || command === "prefetch") return { stdout: "" };
          if (command === "ls-tree") return { stdout: tree };
          if (command === "cat-file-check") throw capError();
          throw new Error(command);
        }),
      }),
    ).rejects.toMatchObject({ code: "pr_workspace.fetch_too_large" });
    await expect(
      readBasePolicySnapshot({
        baseSha,
        timeoutMs: 1_000,
        git: git((command) => {
          if (command === "fetch" || command === "prefetch") return { stdout: "" };
          if (command === "ls-tree") return { stdout: tree };
          if (command === "cat-file-check") return { stdout: `${blobSha} blob 3\n` };
          if (command === "cat-file-batch") throw capError();
          throw new Error(command);
        }),
      }),
    ).rejects.toMatchObject({ code: "pr_workspace.fetch_too_large" });

    const failedPrefetch = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 1_000,
      git: git((command) => {
        if (command === "fetch") return { stdout: "" };
        if (command === "ls-tree") return { stdout: tree };
        throw new Error("prefetch failed");
      }),
    });
    expect(failedPrefetch).toEqual({ kind: "unavailable", reason: "blob_read_failed", baseSha });

    const failed = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 1_000,
      git: git((command) => {
        if (command === "fetch" || command === "prefetch") return { stdout: "" };
        if (command === "ls-tree") return { stdout: tree };
        throw new Error("cat-file failed");
      }),
    });
    expect(failed).toEqual({ kind: "unavailable", reason: "blob_read_failed", baseSha });
  });

  it("prefetches unique blobs once and reads in-cap bodies under GIT_NO_LAZY_FETCH", async () => {
    const baseSha = "a".repeat(40);
    const sharedSha = "b".repeat(40);
    const smallSha = "c".repeat(40);
    const overSha = "d".repeat(40);
    const utfSha = "e".repeat(40);
    const utfBody = Buffer.from("café — → 日本語 🎯\n");
    const sharedBody = Buffer.from("s".repeat(9_000));
    const smallBody = Buffer.from("ok\n");
    const tree = [
      `100644 blob ${sharedSha}\t.pr-agent/shared.mdc`,
      `100644 blob ${sharedSha}\tAGENTS.md`,
      `100644 blob ${smallSha}\t.pr-agent/a.mdc`,
      `100644 blob ${smallSha}\t.pr-agent/z.mdc`,
      `100644 blob ${overSha}\t.pr-agent/big.mdc`,
      `100644 blob ${utfSha}\t.pr-agent/utf.mdc`,
      `120000 blob ${smallSha}\t.pr-agent/link.mdc`,
    ].join("\0");
    const calls: Array<{
      readonly command: string;
      readonly args: readonly string[];
      readonly stdin?: Buffer | string;
      readonly extraEnv?: Record<string, string>;
    }> = [];
    const snapshot = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 1_000,
      git: async (args, _timeoutMs, io) => {
        const command = args.includes("fetch")
          ? args.includes("--stdin")
            ? "prefetch"
            : "fetch"
          : (args[0] ?? "");
        calls.push({ command, args, stdin: io?.stdin, extraEnv: io?.extraEnv });
        if (command === "fetch") return { stdout: "" };
        if (command === "ls-tree") return { stdout: tree };
        if (command === "prefetch") {
          expect(args).toEqual(
            expect.arrayContaining([
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "--no-recurse-submodules",
              "origin",
              "--stdin",
            ]),
          );
          expect(args).not.toContain("--filter=blob:none");
          expect(io?.stdin).toBe(`${[sharedSha, smallSha, overSha, utfSha].join("\n")}\n`);
          return { stdout: "" };
        }
        if (command === "cat-file" && args.some((arg) => arg.startsWith("--batch-check="))) {
          expect(io?.extraEnv).toEqual({ GIT_NO_LAZY_FETCH: "1" });
          return {
            stdout: [
              `${sharedSha} blob 9000`,
              `${smallSha} blob 3`,
              `${overSha} blob 8193`,
              `${utfSha} blob ${utfBody.length}`,
              "",
            ].join("\n"),
          };
        }
        if (command === "cat-file" && args.includes("--batch")) {
          expect(io?.extraEnv).toEqual({ GIT_NO_LAZY_FETCH: "1" });
          expect(io?.stdin).toBe(`${[sharedSha, smallSha, utfSha].join("\n")}\n`);
          const chunks = [sharedBody, smallBody, utfBody].flatMap((body, index) => {
            const sha = [sharedSha, smallSha, utfSha][index] ?? "";
            return [Buffer.from(`${sha} blob ${body.length}\n`), body, Buffer.from("\n")];
          });
          return { stdout: "", stdoutBuffer: Buffer.concat(chunks) };
        }
        throw new Error(command);
      },
    });
    expect(snapshot).toEqual({
      kind: "ok",
      baseSha,
      files: [
        { path: ".pr-agent/a.mdc", blobSha: smallSha, body: "ok\n" },
        { path: ".pr-agent/utf.mdc", blobSha: utfSha, body: utfBody.toString("utf8") },
        { path: ".pr-agent/z.mdc", blobSha: smallSha, body: "ok\n" },
        { path: "AGENTS.md", blobSha: sharedSha, body: sharedBody.toString("utf8") },
      ],
      drops: [
        { path: ".pr-agent/big.mdc", reason: "over_cap" },
        { path: ".pr-agent/link.mdc", reason: "non_regular_mode" },
        { path: ".pr-agent/shared.mdc", reason: "over_cap" },
      ],
    });
    expect(calls.filter((call) => call.command === "prefetch")).toHaveLength(1);
    expect(calls.filter((call) => call.args[0] === "cat-file")).toHaveLength(2);
    expect(
      calls.filter((call) => call.args[0] === "cat-file").map((call) => call.extraEnv),
    ).toEqual([{ GIT_NO_LAZY_FETCH: "1" }, { GIT_NO_LAZY_FETCH: "1" }]);
  });

  it("skips blob fetch and cat-file when every allowlisted path is non-regular", async () => {
    const baseSha = "a".repeat(40);
    const blobSha = "b".repeat(40);
    const commands: string[] = [];
    const snapshot = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 1_000,
      git: async (args) => {
        const command = args.includes("fetch")
          ? args.includes("--stdin")
            ? "prefetch"
            : "fetch"
          : (args[0] ?? "");
        commands.push(command);
        if (command === "fetch") return { stdout: "" };
        if (command === "ls-tree") {
          return { stdout: `120000 blob ${blobSha}\t.pr-agent/link.mdc\0` };
        }
        throw new Error(command);
      },
    });
    expect(snapshot).toEqual({
      kind: "ok",
      baseSha,
      files: [],
      drops: [{ path: ".pr-agent/link.mdc", reason: "non_regular_mode" }],
    });
    expect(commands).toEqual(["fetch", "ls-tree"]);
  });

  it("caches immutable ok/absent base policy snapshots, isolates failures/keys, and bounds bytes", async () => {
    clearBasePolicySnapshotCache();
    const baseSha = "c".repeat(40);
    const cacheKey = { repoKey: "https://github.com/o/policy-cache.git", maxFetchBytes: 1_000_000 };
    let releaseHealthyFetch!: () => void;
    const healthyGate = new Promise<void>((resolve) => {
      releaseHealthyFetch = resolve;
    });
    const failingGit = async () => {
      releaseHealthyFetch();
      throw new AppError({
        domain: "pr_workspace",
        kind: "fetch_too_large",
        message: "object store exceeds cap",
      });
    };
    const healthyGit = async () => {
      await healthyGate;
      return { stdout: "" };
    };

    const [failedConcurrent, healthyConcurrent] = await Promise.allSettled([
      readBasePolicySnapshot({ baseSha, git: failingGit, timeoutMs: 5_000, cacheKey }),
      readBasePolicySnapshot({ baseSha, git: healthyGit, timeoutMs: 5_000, cacheKey }),
    ]);
    expect(failedConcurrent.status).toBe("rejected");
    expect(healthyConcurrent).toEqual({ status: "fulfilled", value: { kind: "absent", baseSha } });

    const cachedHit = await readBasePolicySnapshot({
      baseSha,
      git: async () => {
        throw new Error("cache hit must not invoke git");
      },
      timeoutMs: 5_000,
      cacheKey,
    });
    expect(cachedHit).toEqual({ kind: "absent", baseSha });

    let otherRepoCalls = 0;
    const otherRepo = await readBasePolicySnapshot({
      baseSha,
      git: async () => {
        otherRepoCalls += 1;
        return { stdout: "" };
      },
      timeoutMs: 5_000,
      cacheKey: { repoKey: "https://github.com/o/other-repo.git", maxFetchBytes: 1_000_000 },
    });
    expect(otherRepo).toEqual({ kind: "absent", baseSha });
    expect(otherRepoCalls).toBe(2);

    let otherCapCalls = 0;
    const otherCap = await readBasePolicySnapshot({
      baseSha,
      git: async () => {
        otherCapCalls += 1;
        return { stdout: "" };
      },
      timeoutMs: 5_000,
      cacheKey: { repoKey: cacheKey.repoKey, maxFetchBytes: 500_000 },
    });
    expect(otherCap).toEqual({ kind: "absent", baseSha });
    expect(otherCapCalls).toBe(2);

    const retrySha = "d".repeat(40);
    let failOnce = true;
    const flakyGit = async (args: readonly string[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient network error");
      }
      if (args.includes("ls-tree")) return { stdout: "" };
      return { stdout: "" };
    };
    const failed = await readBasePolicySnapshot({
      baseSha: retrySha,
      git: flakyGit,
      timeoutMs: 5_000,
      cacheKey,
    });
    expect(failed).toEqual({ kind: "unavailable", reason: "fetch_failed", baseSha: retrySha });
    const recovered = await readBasePolicySnapshot({
      baseSha: retrySha,
      git: flakyGit,
      timeoutMs: 5_000,
      cacheKey,
    });
    expect(recovered).toEqual({ kind: "absent", baseSha: retrySha });

    clearBasePolicySnapshotCache();
    const bodyBytes = Buffer.from("x".repeat(32 * 1024), "utf8");
    const blobSha = "b".repeat(40);
    const treeLine = `100644 blob ${blobSha}\tAGENTS.md\0`;
    const batchOut = Buffer.concat([
      Buffer.from(`${blobSha} blob ${bodyBytes.length}\n`, "utf8"),
      bodyBytes,
      Buffer.from("\n", "utf8"),
    ]);
    const makeOkGit = () => async (args: readonly string[]) => {
      if (args.includes("ls-tree")) return { stdout: treeLine };
      if (args.includes("cat-file")) {
        return args.includes("--batch-check=%(objectname) %(objecttype) %(objectsize)")
          ? { stdout: `${blobSha} blob ${bodyBytes.length}\n` }
          : { stdout: "", stdoutBuffer: batchOut };
      }
      return { stdout: "" };
    };
    const shaFor = (index: number) => index.toString(16).padStart(40, "0");
    for (let i = 0; i < 140; i += 1) {
      const snap = await readBasePolicySnapshot({
        baseSha: shaFor(i),
        git: makeOkGit(),
        timeoutMs: 5_000,
        cacheKey,
      });
      expect(snap.kind).toBe("ok");
    }
    let evictedRefetchCalls = 0;
    const refetchedOldest = await readBasePolicySnapshot({
      baseSha: shaFor(0),
      git: async (args) => {
        evictedRefetchCalls += 1;
        return makeOkGit()(args);
      },
      timeoutMs: 5_000,
      cacheKey,
    });
    expect(refetchedOldest.kind).toBe("ok");
    expect(evictedRefetchCalls).toBeGreaterThan(0);

    const newestHit = await readBasePolicySnapshot({
      baseSha: shaFor(139),
      git: async () => {
        throw new Error("newest snapshot should remain cached");
      },
      timeoutMs: 5_000,
      cacheKey,
    });
    expect(newestHit.kind).toBe("ok");
  });
});

type GitHttpDecision =
  | "serve"
  | "hold"
  | { readonly status: number; readonly headers?: Record<string, string> };

type GitHttpRequestRecord = {
  readonly index: number;
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly at: number;
  closedAt: number | null;
};

type GitHttpServer = {
  readonly url: string;
  readonly requests: readonly GitHttpRequestRecord[];
  readonly close: () => Promise<void>;
};

function headerText(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.join(",");
  return value;
}

function serveGitHttpBackend(projectRoot: string, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const protocol = headerText(req.headers["git-protocol"]);
  const encoding = headerText(req.headers["content-encoding"]);
  const cgi = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: headerText(req.headers["content-type"]) ?? "",
      REMOTE_ADDR: "127.0.0.1",
      ...(protocol ? { GIT_PROTOCOL: protocol } : {}),
      ...(encoding ? { HTTP_CONTENT_ENCODING: encoding } : {}),
    },
  });
  req.pipe(cgi.stdin);
  let pending = Buffer.alloc(0);
  let headersSent = false;
  cgi.stdout.on("data", (chunk: Buffer) => {
    if (headersSent) {
      res.write(chunk);
      return;
    }
    pending = Buffer.concat([pending, chunk]);
    const end = pending.indexOf("\r\n\r\n");
    if (end < 0) return;
    headersSent = true;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of pending.subarray(0, end).toString("utf8").split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.write(pending.subarray(end + 4));
  });
  res.on("close", () => {
    if (!res.writableEnded) cgi.kill("SIGKILL");
  });
  cgi.stdout.on("end", () => res.end());
  cgi.on("error", () => res.destroy());
}

async function startGitHttpServer(
  projectRoot: string,
  decide: (index: number) => GitHttpDecision,
): Promise<GitHttpServer> {
  const requests: GitHttpRequestRecord[] = [];
  const server = createServer((req, res) => {
    const record: GitHttpRequestRecord = {
      index: requests.length,
      method: req.method ?? "",
      path: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
      authorization: headerText(req.headers.authorization) ?? null,
      at: performance.now(),
      closedAt: null,
    };
    requests.push(record);
    req.socket.once("close", () => {
      record.closedAt = performance.now();
    });
    const decision = decide(record.index);
    if (decision === "hold") return;
    if (decision === "serve") {
      serveGitHttpBackend(projectRoot, req, res);
      return;
    }
    res.writeHead(decision.status, decision.headers);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address == null || typeof address === "string") throw new Error("no listen address");
  return {
    url: `http://127.0.0.1:${address.port}/remote.git`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function makeHttpPrRemote(root: string): Promise<{
  readonly headSha: string;
  readonly prFiles: ListPullRequestFilesResult;
}> {
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  await git(root, ["init", repo]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, "src.txt"), "one\n");
  await writeFile(join(repo, "support.txt"), "helper\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "base"]);
  const baseSha = await git(repo, ["rev-parse", "HEAD"]);
  await writeFile(join(repo, "src.txt"), "one\ntwo\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "head"]);
  const headSha = await git(repo, ["rev-parse", "HEAD"]);
  await git(root, ["init", "--bare", remote]);
  await git(remote, ["config", "uploadpack.allowFilter", "true"]);
  await git(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  await git(repo, ["push", remote, "HEAD:refs/pull/1/head"]);
  return { headSha, prFiles: await buildPrFilesFromRepo(repo, baseSha, headSha) };
}

function isLiveProcess(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

function appErrorOf(error: unknown): AppError {
  if (!isAppError(error)) throw new Error(`expected AppError, got ${String(error)}`);
  return error;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected rejection");
}

const FETCH_PROOF_PATH = process.env.PR_AGENT_WORKSPACE_FETCH_PROOF;
const LOW_SPEED_PROBE = process.env.PR_AGENT_GIT_LOW_SPEED_PROBE === "1";
const fetchProof: Record<string, unknown> = {};

describe("workspace git fetch over HTTP", () => {
  const shimRoot = mkdtempSync(join(tmpdir(), "workspace-git-shim-"));
  const shimLog = join(shimRoot, "invocations.log");
  const originalPath = process.env.PATH ?? "";
  beforeAll(() => {
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(shimRoot, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${shimLog}'\nexec '${realGit}' "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${shimRoot}:${originalPath}`;
  });

  beforeEach(() => {
    writeFileSync(shimLog, "");
  });

  afterAll(async () => {
    process.env.PATH = originalPath;
    rmSync(shimRoot, { recursive: true, force: true });
  });

  function fetchInvocations(): string[] {
    return readFileSync(shimLog, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("-c core.hooksPath=/dev/null") && / fetch /.test(line));
  }

  it("authenticates fetch with scoped in-memory HTTP Basic auth and writes no credential files", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-http-auth-"));
    const { headSha, prFiles } = await makeHttpPrRemote(root);
    const server = await startGitHttpServer(root, () => "serve");
    const token = "ghs_workspace_auth_token_0123456789";
    const expectedAuthorization = `Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString(
      "base64",
    )}`;
    try {
      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: token,
        prFiles,
        remoteUrlOverride: server.url,
      });
      try {
        expect(server.requests.length).toBeGreaterThan(0);
        for (const request of server.requests) {
          expect(request.authorization).toBe(expectedAuthorization);
        }
        const rootEntries = await readdir(workspace.rootDir);
        expect(rootEntries).not.toContain("git-askpass.sh");
        expect(rootEntries).not.toContain("git-token");
        const invocationLog = readFileSync(shimLog, "utf8");
        expect(invocationLog).not.toContain(token);
        expect(invocationLog).not.toContain(expectedAuthorization);
        expect(await readFile(join(workspace.agentCwd, "src.txt"), "utf8")).toContain("two");
      } finally {
        await workspace.cleanup();
      }
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("falls back to sparse in the same attempt after a silent full fetch times out", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-silent-fetch-"));
    const { headSha, prFiles } = await makeHttpPrRemote(root);
    let holdNextFullFetch = false;
    const server = await startGitHttpServer(root, () => {
      if (holdNextFullFetch) {
        holdNextFullFetch = false;
        return "hold";
      }
      return "serve";
    });
    try {
      await execFile("git", ["ls-remote", server.url]);
      const heldIndex = server.requests.length;
      holdNextFullFetch = true;
      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "SYNTHETICSILENTFETCHTOKEN0123456789",
        prFiles,
        remoteUrlOverride: server.url,
        fetchTimeoutMs: 1_500,
      });
      try {
        const telemetry = workspace.checkoutTelemetry;
        expect(telemetry.mode).toBe("sparse_fallback");
        expect(telemetry.fallbackReason).toBe("fetch_timeout");
        expect(telemetry.fetchAttempts).toHaveLength(2);
        const [full, sparse] = telemetry.fetchAttempts;
        expect(full).toMatchObject({
          checkoutMode: "full",
          outcome: "failed",
          errorCode: "pr_workspace.fetch_timeout",
          failureKind: "timeout",
          timeoutSource: "process_timer",
          exitCode: null,
          signal: "SIGTERM",
          killed: true,
        });
        expect(full?.elapsedMs).toBeGreaterThanOrEqual(1_500);
        expect(full?.elapsedMs).toBeLessThan(1_500 + 2_000 + 2_000);
        expect(sparse).toMatchObject({
          checkoutMode: "sparse",
          outcome: "succeeded",
          exitCode: 0,
          signal: null,
          killed: false,
          timeoutSource: null,
        });

        const held = server.requests[heldIndex];
        const firstSparseRequest = server.requests.find(
          (request) => request.index > heldIndex && request.method === "GET",
        );
        expect(held?.closedAt).not.toBeNull();
        expect(firstSparseRequest).toBeDefined();
        expect(held?.closedAt ?? Infinity).toBeLessThanOrEqual(firstSparseRequest?.at ?? 0);

        const fetches = fetchInvocations();
        expect(fetches).toHaveLength(2);
        expect(fetches[0]).not.toContain("--filter=blob:none");
        expect(fetches[0]).toContain("http.lowSpeedLimit=1000");
        expect(fetches[0]).toContain("http.lowSpeedTime=20");
        expect(fetches[1]).toContain("--filter=blob:none");
        expect(fetches[1]).toContain("http.lowSpeedLimit=1000");

        expect(workspace.reader.checkoutMode).toBe("sparse");
        expect(workspace.reader.getCoverage()).toMatchObject({ mode: "sparse" });
        expect(await readFile(join(workspace.agentCwd, "src.txt"), "utf8")).toContain("two");
        expect(workspace.reader.checkoutPaths.has("support.txt")).toBe(false);
        await expect(readFile(join(workspace.agentCwd, "support.txt"), "utf8")).rejects.toThrow();

        const properties = workspaceCheckoutProperties({ telemetry, reused: false });
        expect(properties).toMatchObject({
          workspace_checkout_mode: "sparse_fallback",
          workspace_fallback_reason: "fetch_timeout",
          workspace_checkout_reused: false,
          git_operation: "fetch",
          git_exit_code: 0,
          git_signal: null,
          git_killed: false,
          git_timeout_source: null,
          fallback_git_error_code: "pr_workspace.fetch_timeout",
          fallback_git_error_kind: "timeout",
          fallback_git_exit_code: null,
          fallback_git_signal: "SIGTERM",
          fallback_git_killed: true,
          fallback_git_timeout_source: "process_timer",
        });
        expect(JSON.stringify(telemetry)).not.toContain("SYNTHETICSILENTFETCHTOKEN");

        const spans: Array<Record<string, unknown>> = [];
        const drain = initTraces(
          makeTestConfig({ runtime: { role: "worker" }, posthog: { projectToken: "phc" } }),
          {
            capture: (input) => spans.push(input.properties),
            flush: async () => undefined,
            shutdown: async () => undefined,
          },
        );
        await startWorkTrace(
          {
            executionId: "proof-execution",
            workItemId: "proof-work-item",
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            installationId: 1,
            provider: "openai",
            model: "proof-model",
          },
          async () => annotateExecution({ extra: properties }),
        );
        await drain();
        expect(JSON.stringify(spans)).not.toContain("SYNTHETICSILENTFETCHTOKEN");
        const executionSpan = spans.find((span) => span.$ai_span_name === "execution");
        expect(executionSpan).toMatchObject({ status: "ok", ...properties });
        expect(executionSpan).not.toHaveProperty("$ai_error");

        fetchProof.silentFullFetchFallback = {
          telemetry,
          executionSpan,
          cleanup: {
            heldRequestClosedBeforeSparseFetch: true,
            heldRequestClosedAfterMs: Math.round((held?.closedAt ?? 0) - (held?.at ?? 0)),
            fetchInvocations: fetches.map((line) =>
              line.includes("--filter=blob:none") ? "sparse" : "full",
            ),
          },
          checkout: {
            readerCheckoutMode: workspace.reader.checkoutMode,
            coverage: workspace.reader.getCoverage(),
            changedFilePresent: true,
            unrelatedPathAbsent: true,
          },
        };
      } finally {
        await workspace.cleanup();
      }
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("terminates an oversized smart-http fetch at the byte ceiling", async () => {
    const payloadBytes = 16 * 1024 * 1024;
    const capBytes = 1024 * 1024;
    const fixture = await getLargeBlobPrFixture({ payloadBytes, largeInBase: false });
    const server = await startGitHttpServer(fixture.root, () => "serve");
    const watcher = watchWorkspaceObjectStores((rootDir) => join(rootDir, "private", "objects"));
    let error: AppError;
    try {
      error = appErrorOf(
        await rejectionOf(
          withThrottledGitUploadPack(() =>
            prepareLocalPrWorkspace({
              owner: "owner",
              repo: "repo",
              prNumber: 1,
              headSha: fixture.headSha,
              installationToken: "unused-token",
              prFiles: fixture.prFiles,
              remoteUrlOverride: server.url,
              maxFetchBytes: capBytes,
            }),
          ),
        ),
      );
    } finally {
      await watcher.stop();
      await server.close();
    }

    expect(error.code).toBe("pr_workspace.fetch_too_large");
    expect(watcher.highWater()).toBeGreaterThan(0);
    expect(watcher.highWater()).toBeLessThan(8 * 1024 * 1024);
    expect(watcher.highWater()).toBeLessThan(payloadBytes / 2);
    expect(workspaceCheckoutTelemetryFromError(error)).toMatchObject({
      mode: "sparse_fallback",
      fallbackReason: "fetch_too_large",
      fetchAttempts: [
        { checkoutMode: "full", outcome: "failed", errorCode: "pr_workspace.fetch_too_large" },
        { checkoutMode: "sparse", outcome: "failed", errorCode: "pr_workspace.fetch_too_large" },
      ],
    });
    const fetches = fetchInvocations();
    expect(fetches).toHaveLength(2);
    expect(fetches[0]).not.toContain("--filter=blob:none");
    expect(fetches[1]).toContain("--filter=blob:none");
    fetchProof.smartHttpByteCap = {
      transport: "smart-http",
      payloadBytes,
      capBytes,
      highWaterBytes: watcher.highWater(),
      errorCode: error.code,
      telemetry: workspaceCheckoutTelemetryFromError(error),
      fetchInvocations: fetches.map((line) =>
        line.includes("--filter=blob:none") ? "sparse" : "full",
      ),
    };
    await expectAllocatedWorkspaceRootsRemoved();
  });

  it("falls back to sparse after a generic Git transport failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-git-error-fetch-"));
    const { headSha, prFiles } = await makeHttpPrRemote(root);
    const server = await startGitHttpServer(root, (index) =>
      index === 0 ? { status: 500 } : "serve",
    );
    try {
      const workspace = await prepareLocalPrWorkspace({
        owner: "owner",
        repo: "repo",
        prNumber: 1,
        headSha,
        installationToken: "unused-token",
        prFiles,
        remoteUrlOverride: server.url,
      });
      try {
        expect(workspace.checkoutTelemetry.mode).toBe("sparse_fallback");
        expect(workspace.checkoutTelemetry.fallbackReason).toBe("git_failed");
        expect(workspace.checkoutTelemetry.fetchAttempts[0]).toMatchObject({
          checkoutMode: "full",
          outcome: "failed",
          errorCode: "pr_workspace.git_failed",
          failureKind: "git",
          exitCode: 128,
          signal: null,
          killed: false,
          timeoutSource: null,
        });
        expect(workspace.checkoutTelemetry.fetchAttempts[0]?.stderr).toContain(
          "returned error: 500",
        );
        expect(fetchInvocations()).toHaveLength(2);
        expect(await readFile(join(workspace.agentCwd, "src.txt"), "utf8")).toContain("two");
      } finally {
        await workspace.cleanup();
      }
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "auth denial",
      prNumber: 1,
      decide: (): GitHttpDecision => ({
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="git"' },
      }),
      failureKind: "auth",
      errorKind: "auth",
    },
    {
      name: "missing ref",
      prNumber: 2,
      decide: (): GitHttpDecision => "serve",
      failureKind: "missing_ref",
      errorKind: "not_found",
    },
  ])(
    "keeps $name terminal and never starts a sparse fallback",
    async ({ prNumber, decide, failureKind, errorKind }) => {
      const root = await mkdtemp(join(tmpdir(), "workspace-terminal-fetch-"));
      const { headSha, prFiles } = await makeHttpPrRemote(root);
      const server = await startGitHttpServer(root, decide);
      try {
        const error = appErrorOf(
          await rejectionOf(
            prepareLocalPrWorkspace({
              owner: "owner",
              repo: "repo",
              prNumber,
              headSha,
              installationToken: "unused-token",
              prFiles,
              remoteUrlOverride: server.url,
            }),
          ),
        );
        expect(error.code).toBe("pr_workspace.git_failed");
        expect(error.context).toMatchObject({
          operation: "fetch",
          checkoutMode: "full",
          failureKind,
          exitCode: 128,
          signal: null,
          killed: false,
          timeoutSource: null,
        });
        expect(error.context).not.toHaveProperty("fallback");
        expect(retryDispositionFor(error)).toBe("terminal");
        expect(classifyFailure(error)).toMatchObject({ failureDomain: "internal", errorKind });
        expect(fetchInvocations()).toHaveLength(1);
        expect(workspaceCheckoutTelemetryFromError(error)).toMatchObject({
          mode: "full",
          fetchAttempts: [{ checkoutMode: "full", outcome: "failed", failureKind }],
        });
        await expectAllocatedWorkspaceRootsRemoved();
      } finally {
        await server.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("surfaces the sparse failure as primary when the fallback also fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-fallback-fail-"));
    const { headSha, prFiles } = await makeHttpPrRemote(root);
    const server = await startGitHttpServer(root, (index) =>
      index === 0 ? "hold" : { status: 502 },
    );
    try {
      const error = appErrorOf(
        await rejectionOf(
          prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            installationToken: "unused-token",
            prFiles,
            remoteUrlOverride: server.url,
            fetchTimeoutMs: 1_000,
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.git_failed");
      expect(error.context).toMatchObject({
        operation: "fetch",
        checkoutMode: "sparse",
        failureKind: "git",
        exitCode: 128,
        timeoutSource: null,
        fallback: {
          checkoutMode: "full",
          errorCode: "pr_workspace.fetch_timeout",
          failureKind: "timeout",
          timeoutSource: "process_timer",
          signal: "SIGTERM",
          killed: true,
        },
      });
      expect(error.cause).toBeUndefined();
      expect(classifyFailure(error)).toMatchObject({
        failureDomain: "internal",
        errorKind: "git",
      });
      expect(classifyFailure(error)).not.toHaveProperty("timeoutSource");
      expect(retryDispositionFor(error)).toBe("transient");
      expect(fetchInvocations()).toHaveLength(2);
      expect(workspaceCheckoutTelemetryFromError(error)).toMatchObject({
        mode: "sparse_fallback",
        fallbackReason: "fetch_timeout",
        fetchAttempts: [
          { checkoutMode: "full", outcome: "failed", errorCode: "pr_workspace.fetch_timeout" },
          { checkoutMode: "sparse", outcome: "failed", errorCode: "pr_workspace.git_failed" },
        ],
      });
      await expectAllocatedWorkspaceRootsRemoved();
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never creates a second fallback for an initially sparse checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-sparse-fail-"));
    const { headSha, prFiles } = await makeHttpPrRemote(root);
    const server = await startGitHttpServer(root, () => ({ status: 500 }));
    try {
      const error = appErrorOf(
        await rejectionOf(
          prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            installationToken: "unused-token",
            prFiles,
            repositorySizeKb: LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB + 1,
            remoteUrlOverride: server.url,
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.git_failed");
      expect(error.context).toMatchObject({ checkoutMode: "sparse", failureKind: "git" });
      expect(error.context).not.toHaveProperty("fallback");
      const fetches = fetchInvocations();
      expect(fetches).toHaveLength(1);
      expect(fetches[0]).toContain("--filter=blob:none");
      expect(workspaceCheckoutTelemetryFromError(error)).toMatchObject({
        mode: "sparse",
        fetchAttempts: [{ checkoutMode: "sparse", outcome: "failed" }],
      });
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.runIf(LOW_SPEED_PROBE)(
    "observes Git's own low-speed exit under the production fetch deadline",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "workspace-low-speed-"));
      const { headSha, prFiles } = await makeHttpPrRemote(root);
      const server = await startGitHttpServer(root, (index) => (index === 0 ? "hold" : "serve"));
      try {
        const workspace = await prepareLocalPrWorkspace({
          owner: "owner",
          repo: "repo",
          prNumber: 1,
          headSha,
          installationToken: "unused-token",
          prFiles,
          remoteUrlOverride: server.url,
        });
        try {
          const full = workspace.checkoutTelemetry.fetchAttempts[0];
          expect(workspace.checkoutTelemetry).toMatchObject({
            mode: "sparse_fallback",
            fallbackReason: "git_low_speed",
          });
          expect(full).toMatchObject({
            errorCode: "pr_workspace.git_failed",
            failureKind: "timeout",
            timeoutSource: "git_low_speed",
            exitCode: 128,
            killed: false,
          });
          expect(full?.stderr).toMatch(/Operation too slow/);
          expect(full?.elapsedMs).toBeLessThan(60_000);
          fetchProof.gitLowSpeedProbe = { telemetry: workspace.checkoutTelemetry };
        } finally {
          await workspace.cleanup();
        }
      } finally {
        await server.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps policy snapshot upload-pack POSTs constant as allowlisted files grow", async () => {
    const utfBody = "café — → 日本語 🎯\n";
    const sharedBody = "s".repeat(9_000);
    const duplicateBody = "same-blob\n";
    const counts: number[] = [];
    for (const ruleCount of [10, 15]) {
      const root = await mkdtemp(join(tmpdir(), `workspace-policy-http-${ruleCount}-`));
      const repo = join(root, "repo");
      const remote = join(root, "remote.git");
      try {
        await git(root, ["init", repo]);
        await git(repo, ["config", "user.email", "test@example.com"]);
        await git(repo, ["config", "user.name", "Test"]);
        await mkdir(join(repo, ".pr-agent"));
        await writeFile(join(repo, ".pr-agent", "shared.mdc"), sharedBody);
        await writeFile(join(repo, "AGENTS.md"), sharedBody);
        await writeFile(join(repo, ".pr-agent", "big.mdc"), "b".repeat(8193));
        await writeFile(join(repo, "secret-target.txt"), "secret-target-body\n");
        await symlink("../secret-target.txt", join(repo, ".pr-agent", "link.mdc"));
        await writeFile(join(repo, ".pr-agent", "utf.mdc"), utfBody);
        await writeFile(join(repo, ".pr-agent", "dup-a.mdc"), duplicateBody);
        await writeFile(join(repo, ".pr-agent", "dup-z.mdc"), duplicateBody);
        for (let index = 0; index < ruleCount; index += 1) {
          await writeFile(
            join(repo, ".pr-agent", `rule-${String(index).padStart(2, "0")}.mdc`),
            `rule ${index}\n`,
          );
        }
        await writeFile(join(repo, "src.txt"), "one\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "base"]);
        const baseSha = await git(repo, ["rev-parse", "HEAD"]);
        await writeFile(join(repo, "src.txt"), "one\ntwo\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "head"]);
        const headSha = await git(repo, ["rev-parse", "HEAD"]);
        await git(root, ["init", "--bare", remote]);
        await git(remote, ["config", "uploadpack.allowFilter", "true"]);
        await git(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
        await git(repo, ["push", remote, "HEAD:refs/pull/1/head"]);
        const prFiles = await buildPrFilesFromRepo(repo, baseSha, headSha);
        const server = await startGitHttpServer(root, () => "serve");
        try {
          const workspace = await prepareLocalPrWorkspace({
            owner: "owner",
            repo: "repo",
            prNumber: 1,
            headSha,
            baseSha,
            installationToken: "unused",
            prFiles,
            remoteUrlOverride: server.url,
          });
          try {
            expect(workspace.policySnapshot.kind).toBe("ok");
            if (workspace.policySnapshot.kind !== "ok") return;
            const byPath = new Map(
              workspace.policySnapshot.files.map((file) => [file.path, file.body]),
            );
            expect(byPath.get("AGENTS.md")).toBe(sharedBody);
            expect(byPath.get(".pr-agent/utf.mdc")).toBe(utfBody);
            expect(byPath.get(".pr-agent/dup-a.mdc")).toBe(duplicateBody);
            expect(byPath.get(".pr-agent/dup-z.mdc")).toBe(duplicateBody);
            expect(byPath.has(".pr-agent/shared.mdc")).toBe(false);
            expect(byPath.has(".pr-agent/big.mdc")).toBe(false);
            expect(byPath.has(".pr-agent/link.mdc")).toBe(false);
            for (let index = 0; index < ruleCount; index += 1) {
              expect(byPath.get(`.pr-agent/rule-${String(index).padStart(2, "0")}.mdc`)).toBe(
                `rule ${index}\n`,
              );
            }
            expect(workspace.policySnapshot.files).toHaveLength(ruleCount + 4);
            expect(workspace.policySnapshot.drops).toEqual([
              { path: ".pr-agent/big.mdc", reason: "over_cap" },
              { path: ".pr-agent/link.mdc", reason: "non_regular_mode" },
              { path: ".pr-agent/shared.mdc", reason: "over_cap" },
            ]);
            const posts = server.requests.filter(
              (request) => request.method === "POST" && request.path.includes("git-upload-pack"),
            );
            expect(posts.length).toBeLessThan(ruleCount);
            counts.push(posts.length);
          } finally {
            await workspace.cleanup();
          }
        } finally {
          await server.close();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
    expect(counts).toHaveLength(2);
    expect(counts[0]).toBe(counts[1]);
    expect(counts[0]).toBeLessThanOrEqual(4);
  });

  it("enforces MAX_REPO_POLICY_FILES before prefetching .pr-agent/*.mdc blobs", async () => {
    const baseSha = "b".repeat(40);
    const totalRules = 25;
    const lsTreeRecords = Array.from({ length: totalRules }, (_, i) => {
      const idx = String(i).padStart(2, "0");
      const oid = idx.padEnd(40, "a");
      return `100644 blob ${oid}\t.pr-agent/rule-${idx}.mdc`;
    });
    const prefetchedOids: string[] = [];
    const snapshot = await readBasePolicySnapshot({
      baseSha,
      timeoutMs: 5_000,
      git: async (args, _timeoutMs, io) => {
        if (args.includes("fetch") && args.includes("--stdin")) {
          prefetchedOids.push(
            ...(typeof io?.stdin === "string" ? io.stdin.trim().split("\n").filter(Boolean) : []),
          );
          return { stdout: "" };
        }
        if (args.includes("fetch")) return { stdout: "" };
        if (args[0] === "ls-tree") return { stdout: `${lsTreeRecords.join("\0")}\0` };
        if (args[0] === "cat-file" && args[1]?.startsWith("--batch-check")) {
          const lines = (typeof io?.stdin === "string" ? io.stdin.trim().split("\n") : [])
            .filter(Boolean)
            .map((oid) => `${oid} blob 4`);
          return { stdout: `${lines.join("\n")}\n` };
        }
        if (args[0] === "cat-file" && args[1] === "--batch") {
          const chunks = (typeof io?.stdin === "string" ? io.stdin.trim().split("\n") : [])
            .filter(Boolean)
            .map((oid) => Buffer.from(`${oid} blob 4\nrule\n`, "utf8"));
          const buf = Buffer.concat(chunks);
          return { stdout: buf.toString("utf8"), stdoutBuffer: buf };
        }
        throw new Error(`unexpected git call: ${args.join(" ")}`);
      },
    });
    expect(snapshot.kind).toBe("ok");
    if (snapshot.kind !== "ok") return;
    expect(prefetchedOids).toHaveLength(20);
    expect(snapshot.files).toHaveLength(20);
    expect(snapshot.drops).toHaveLength(5);
    expect(snapshot.drops.every((d) => d.reason === "over_cap")).toBe(true);
  });
});

describe("workspace git process ownership", () => {
  it("swallows EPIPE when git exits before bounded stdin is written", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-stdin-epipe-"));
    try {
      const error = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(["-c", "alias.die=!exit 1", "die"], {
            cwd: root,
            timeoutMs: 5_000,
            stdin: Buffer.alloc(1_048_576, 0x61),
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.git_failed");
      expect(error.context).toMatchObject({
        operation: "other",
        failureKind: "git",
        exitCode: 1,
        killed: false,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("escalates to SIGKILL for a descendant that ignores SIGTERM after its leader exits", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-process-tree-"));
    const pidFile = join(root, "helper.pid");
    try {
      const error = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(
            [
              "-c",
              `alias.stall=!sh -c 'trap "" TERM; echo $$ > ${pidFile}; exec sleep 30' & sleep 0.2`,
              "stall",
            ],
            { cwd: root, timeoutMs: 600 },
          ),
        ),
      );
      const helperPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(helperPid) && helperPid > 0).toBe(true);
      expect(error.code).toBe("pr_workspace.git_failed");
      expect(error.context).toMatchObject({
        operation: "other",
        failureKind: "timeout",
        timeoutSource: "process_timer",
        exitCode: 0,
        killed: true,
        cleanup: "complete",
      });
      expect(Number(error.context.elapsedMs)).toBeGreaterThanOrEqual(600 + 2_000);
      expect(isLiveProcess(helperPid)).toBe(false);
      fetchProof.processTree = {
        context: error.context,
        helperLiveAfterSettlement: isLiveProcess(helperPid),
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a quick object write that finishes between monitor polls", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-quick-write-cap-"));
    try {
      await git(root, ["init"]);
      await writeFile(join(root, "new.txt"), "quick write\n");
      const error = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(["add", "new.txt"], {
            cwd: root,
            timeoutMs: 1_000,
            objectStoreByteLimit: {
              objectsDir: join(root, ".git", "objects"),
              maxBytes: 1,
            },
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.fetch_too_large");
      expect(error.context).toMatchObject({
        operation: "add",
        maxFetchBytes: 1,
      });
      expect(Number(error.context.objectStoreBytes)).toBeGreaterThan(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies the object-store ceiling to no-match pinned grep execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-pinned-grep-cap-"));
    try {
      await git(root, ["init"]);
      await writeFile(join(root, "new.txt"), "pinned grep\n");
      await git(root, ["add", "new.txt"]);
      const error = appErrorOf(
        await rejectionOf(
          gitGrepWorkspace(
            { privateGitDir: join(root, ".git"), agentCwd: root },
            {
              query: "absent-no-match",
              maxResults: 10,
              timeoutMs: 1_000,
              objectStoreByteLimit: {
                objectsDir: join(root, ".git", "objects"),
                maxBytes: 1,
              },
            },
          ),
        ),
      );
      expect(error.code).toBe("pr_workspace.fetch_too_large");
      expect(error.context).toMatchObject({ operation: "grep", maxFetchBytes: 1 });

      const fullModeResult = await gitGrepWorkspace(
        { privateGitDir: join(root, ".git"), agentCwd: root },
        {
          query: "pinned grep",
          maxResults: 10,
          timeoutMs: 1_000,
          checkoutMode: "full",
          objectStoreByteLimit: {
            objectsDir: join(root, ".git", "objects"),
            maxBytes: 1,
          },
        },
      );
      expect(fullModeResult.matches).toEqual([{ path: "new.txt", line: 1, text: "pinned grep" }]);

      const sparseError = appErrorOf(
        await rejectionOf(
          gitGrepWorkspace(
            { privateGitDir: join(root, ".git"), agentCwd: root },
            {
              query: "pinned grep",
              maxResults: 10,
              timeoutMs: 1_000,
              checkoutMode: "sparse",
              objectStoreByteLimit: {
                objectsDir: join(root, ".git", "objects"),
                maxBytes: 1,
              },
            },
          ),
        ),
      );
      expect(sparseError.code).toBe("pr_workspace.fetch_too_large");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed when the object-store monitor cannot scan", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-monitor-error-"));
    const objectsDir = join(root, "objects");
    try {
      await mkdir(objectsDir);
      await chmod(objectsDir, 0);
      const error = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(["grep", "definitely-not-present"], {
            cwd: process.cwd(),
            timeoutMs: 1_000,
            objectStoreByteLimit: { objectsDir, maxBytes: 1 },
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.git_failed");
      expect(error.code).not.toBe("pr_workspace.fetch_too_large");
      expect(error.context).toMatchObject({
        operation: "grep",
        objectStoreMonitorErrorCode: "EACCES",
      });
      expect(error.context.objectStoreBytes).toBeUndefined();
    } finally {
      await chmod(objectsDir, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("accepts exactly capped and concurrently missing object stores", async () => {
    expect(() => assertObjectStoreWithinCap(1_024, 1_024)).not.toThrow();
    let overCapError: unknown;
    try {
      assertObjectStoreWithinCap(1_025, 1_024);
    } catch (error) {
      overCapError = error;
    }
    expect(overCapError).toMatchObject({
      code: "pr_workspace.fetch_too_large",
      context: { objectStoreBytes: 1_025, maxFetchBytes: 1_024 },
    });

    const root = await mkdtemp(join(tmpdir(), "workspace-missing-objects-"));
    const objectsDir = join(root, "objects");
    const missingDir = join(root, "missing");
    try {
      await mkdir(objectsDir);
      await writeFile(join(objectsDir, "object"), Buffer.alloc(4_096));
      const objectStoreBytes = await scanObjectStoreAllocatedBytes(objectsDir);
      expect(objectStoreBytes).toBeGreaterThan(0);
      await expect(
        enforceObjectStoreByteCap(objectsDir, objectStoreBytes),
      ).resolves.toBeUndefined();
      await expect(
        enforceObjectStoreByteCap(objectsDir, objectStoreBytes - 1),
      ).rejects.toMatchObject({
        code: "pr_workspace.fetch_too_large",
        context: { objectStoreBytes, maxFetchBytes: objectStoreBytes - 1 },
      });
      await expect(scanObjectStoreAllocatedBytes(missingDir)).resolves.toBe(0);
      await expect(enforceObjectStoreByteCap(missingDir, 1)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("wraps post-hoc object-store measurement failures in workspace Git errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-posthoc-measure-error-"));
    const objectsDir = join(root, "objects");
    try {
      await mkdir(objectsDir);
      await chmod(objectsDir, 0);
      await expect(enforceObjectStoreByteCap(objectsDir, 1)).rejects.toMatchObject({
        code: "pr_workspace.git_failed",
        context: { objectStoreMonitorErrorCode: "EACCES", maxFetchBytes: 1 },
      });
    } finally {
      await chmod(objectsDir, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("completes cleanup without SIGKILL when the group exits after SIGTERM", async () => {
    const pid = 1234;
    const child = Object.assign(new ChildProcess(), { pid });
    vi.mocked(spawn).mockReturnValueOnce(child);
    const kill = vi
      .spyOn(process, "kill")
      .mockReturnValueOnce(true)
      .mockImplementation(() => {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const run = runGitProcess(["status"], {
        cwd: process.cwd(),
        env: {},
        timeoutMs: 10,
        maxBufferBytes: 1024,
      });

      await vi.advanceTimersToNextTimerAsync();
      expect(kill.mock.calls).toEqual([[-pid, "SIGTERM"]]);
      child.emit("exit", null, "SIGTERM");
      await vi.advanceTimersToNextTimerAsync();
      await expect(run).resolves.toMatchObject({
        signal: "SIGTERM",
        timedOut: true,
        killed: true,
        cleanup: "complete",
      });
      expect(kill.mock.calls).toEqual([
        [-pid, "SIGTERM"],
        [-pid, 0],
      ]);
    } finally {
      vi.useRealTimers();
      kill.mockRestore();
      vi.mocked(spawn).mockReset();
    }
  });

  it("reports spawn failures without a timeout or fallback-eligible kind", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-spawn-fail-"));
    try {
      const error = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(["status"], {
            cwd: root,
            processCwd: join(root, "missing"),
            timeoutMs: 1_000,
          }),
        ),
      );
      expect(error.code).toBe("pr_workspace.git_failed");
      expect(error.context).toMatchObject({
        operation: "status",
        spawnErrorCode: "ENOENT",
        exitCode: null,
        signal: null,
        killed: false,
        timeoutSource: null,
        failureKind: "git",
      });
      expect(error.cause).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sweeps stale workspace roots when PID is reused with a different start-time or UID and leaves unowned /tmp files untouched", async () => {
    const staleRoot = await mkdtemp(join(tmpdir(), READONLY_WORKSPACE_ROOT_PREFIX));
    const unownedSpill = join(tmpdir(), `pr-agent-read-spill-other-job-${Date.now()}.txt`);
    const stale = new Date(Date.now() - 4 * 3_600_000);
    try {
      await writeFile(
        join(staleRoot, ".pr-agent-workspace-owner.json"),
        JSON.stringify({
          pid: process.pid,
          heartbeatAtMs: stale.getTime(),
          uid: typeof process.getuid === "function" ? process.getuid() : 1000,
          startTimeTicks: "1",
        }),
      );
      await utimes(staleRoot, stale, stale);
      await writeFile(unownedSpill, "other job spill", "utf8");
      await utimes(unownedSpill, stale, stale);

      await sweepStaleOwnedWorkspaces({
        nowMs: Date.now(),
        isPidAlive: () => true,
        readProcessIdentity: async () => ({
          uid: typeof process.getuid === "function" ? process.getuid() : 1000,
          startTimeTicks: "99999999",
        }),
      });
      await expect(stat(staleRoot)).rejects.toMatchObject({ code: "ENOENT" });

      await cleanupStaleLocalPrWorkspaces({ staleAgeSeconds: 1 });
      expect((await stat(unownedSpill)).isFile()).toBe(true);
    } finally {
      await rm(staleRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(unownedSpill, { force: true }).catch(() => undefined);
    }
  });

  it("settles exactly once when the deadline races process exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-race-"));
    try {
      for (const timeoutMs of [1, 2, 5, 10, 20, 40, 80]) {
        const error = appErrorOf(
          await rejectionOf(
            runWorkspaceGit(["-c", "alias.quick=!exit 3", "quick"], { cwd: root, timeoutMs }),
          ),
        );
        expect(error.code).toBe("pr_workspace.git_failed");
        if (error.context.timeoutSource === "process_timer") {
          expect(error.context).toMatchObject({ failureKind: "timeout", killed: true });
        } else {
          expect(error.context).toMatchObject({
            failureKind: "git",
            exitCode: 3,
            killed: false,
            timeoutSource: null,
          });
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("scrubs secrets from the git child environment", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-git-env-"));
    const previous = {
      DATABASE_URL: process.env.DATABASE_URL,
      GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      WEBHOOK_SECRET: process.env.WEBHOOK_SECRET,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    };
    process.env.DATABASE_URL = "postgres://synthetic:secret@127.0.0.1:5432/pr_agent";
    process.env.GITHUB_APP_PRIVATE_KEY = "synthetic-github-app-private-key";
    process.env.OPENAI_API_KEY = "sk-synthetic-openai-key";
    process.env.WEBHOOK_SECRET = "synthetic-webhook-secret";
    process.env.HTTPS_PROXY = "https://proxy.test.example";
    process.env.SSH_AUTH_SOCK = "/tmp/synthetic-ssh-agent.sock";
    try {
      const result = await runWorkspaceGit(["-c", "alias.dumpenv=!printenv", "dumpenv"], {
        cwd: root,
        timeoutMs: 5_000,
      });
      expect(result.stdout).toMatch(/^PATH=/m);
      expect(result.stdout).toContain(`GIT_CONFIG_GLOBAL=${devNull}`);
      expect(result.stdout).toContain("GIT_CONFIG_NOSYSTEM=1");
      expect(result.stdout).toContain("HTTPS_PROXY=https://proxy.test.example");
      expect(result.stdout).not.toContain("DATABASE_URL=");
      expect(result.stdout).not.toContain("GITHUB_APP_PRIVATE_KEY=");
      expect(result.stdout).not.toContain("OPENAI_API_KEY=");
      expect(result.stdout).not.toContain("WEBHOOK_SECRET=");
      expect(result.stdout).not.toContain("SSH_AUTH_SOCK=");
      expect(result.stdout).not.toContain("synthetic-github-app-private-key");
      expect(result.stdout).not.toContain("sk-synthetic-openai-key");
      expect(result.stdout).not.toContain("synthetic-webhook-secret");
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores the user global git config from HOME", async () => {
    const home = await mkdtemp(join(tmpdir(), "workspace-git-home-dir-"));
    const previousHome = process.env.HOME;
    try {
      await writeFile(
        join(home, ".gitconfig"),
        "[alias]\n  fixture = !exit 7\n[diff]\n  external = /bin/false\n",
      );
      process.env.HOME = home;
      const result = await runWorkspaceGit(["config", "--list"], {
        cwd: home,
        timeoutMs: 5_000,
      });
      expect(result.stdout).not.toContain("alias.fixture");
      expect(result.stdout).not.toContain("/bin/false");
      expect(result.stdout).toContain("diff.external=\n");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("redacts secrets split across stream chunks and diagnostic cut boundaries", async () => {
    const root = await mkdtemp(join(tmpdir(), "workspace-redaction-"));
    const secret = "SYNTHETICSECRETVALUE0123456789abcdefXYZ";
    const head = secret.slice(0, 17);
    const tail = secret.slice(17);
    try {
      const split = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(
            [
              "-c",
              `alias.leak=!printf 'fatal: prefix ${head}' >&2; sleep 0.1; printf '${tail} https://x-access-token:${secret}@example.invalid/r.git\\n' >&2; printf '%0990d' 0 >&2; exit 1`,
              "leak",
            ],
            { cwd: root, timeoutMs: 5_000, redactSecrets: [secret] },
          ),
        ),
      );
      const limited = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(
            ["-c", `alias.cut=!printf 'fatal: partial ${secret}' >&2; sleep 1`, "cut"],
            { cwd: root, timeoutMs: 5_000, redactSecrets: [secret], maxBufferBytes: 30 },
          ),
        ),
      );
      const classified = appErrorOf(
        await rejectionOf(
          runWorkspaceGit(
            [
              "-c",
              "alias.denied=!printf 'fatal: Authentication failed for x\\n' >&2; head -c 3000 /dev/zero | tr '\\0' 'n' >&2; exit 128",
              "denied",
            ],
            { cwd: root, timeoutMs: 5_000 },
          ),
        ),
      );
      expect(limited.context).toMatchObject({ outputLimited: true, failureKind: "git" });
      expect(classified.context.failureKind).toBe("auth");
      expect(String(classified.context.stderr)).not.toContain("Authentication failed");
      for (const error of [split, limited, classified]) {
        expect(String(error.context.stderr).length).toBeLessThanOrEqual(1_000);
        expect(error.cause).toBeUndefined();
        const serialized = [
          JSON.stringify(serializeAppError(error)),
          JSON.stringify(classifyFailure(error)),
          error.message,
          String(error),
        ].join("\n");
        for (const fragment of [secret, head, tail, secret.slice(0, 10), secret.slice(-10)]) {
          expect(serialized).not.toContain(fragment);
        }
        expect(serialized).not.toContain("x-access-token:");
        expect(serialized).not.toContain("alias.");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

afterAll(async () => {
  if (FETCH_PROOF_PATH) {
    await mkdir(dirname(FETCH_PROOF_PATH), { recursive: true });
    await writeFile(
      FETCH_PROOF_PATH,
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          reproduce: `PR_AGENT_WORKSPACE_FETCH_PROOF=${FETCH_PROOF_PATH}${LOW_SPEED_PROBE ? " PR_AGENT_GIT_LOW_SPEED_PROBE=1" : ""} npm run test -- test/localPrWorkspace.test.ts`,
          gitVersion: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
          ...fetchProof,
        },
        null,
        2,
      )}\n`,
    );
  }
});
