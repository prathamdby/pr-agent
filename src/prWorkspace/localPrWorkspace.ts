import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrResource } from "../agentWork/types.ts";
import { AppError, errorCode, errorMessage, isAppError } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import {
  assertPullRequestFilesHeadSha,
  fetchPullRequestFiles,
  isCanonicalPullRequestFiles,
  type ListPullRequestFilesResult,
  type PullRequestFileEntry,
  type PullRequestForFileList,
} from "../github/listPullRequestFiles.ts";
import {
  buildReviewPreflightMetadataFromWorkspace,
  type ReviewPreflightMetadata,
} from "../review/placement.ts";
import {
  LOCAL_WORKSPACE_CLONE_TIMEOUT_MS,
  LOCAL_WORKSPACE_FETCH_LOW_SPEED_LIMIT_BYTES,
  LOCAL_WORKSPACE_FETCH_LOW_SPEED_TIME_SECONDS,
  LOCAL_WORKSPACE_FETCH_SLOW_WARN_RATIO,
  LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
  LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB,
  LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE,
  LOCAL_WORKSPACE_MAX_FETCH_BYTES,
  LOCAL_WORKSPACE_MAX_FILE_BYTES,
  LOCAL_WORKSPACE_MIN_FREE_SPACE_BYTES,
  LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS,
  LOCAL_WORKSPACE_SYMBOL_INDEX_BUILD_TIMEOUT_MS,
  LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_SYMBOLS,
  LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY,
  MAX_PR_FILES_LISTED,
  MAX_PR_FILES_PATCH_BYTES,
  PR_REPOSITORY_VIEW_RELEASE_GRACE_MS,
} from "../settings/index.ts";
import { unrefTimer } from "../util/unrefTimer.ts";
import type { WorkspaceGitTestTransport } from "./gitGateway.ts";
import { readBasePolicySnapshot, type PolicySnapshot } from "./policySnapshot.ts";
import {
  createPinnedRepositoryReader,
  readRepositorySource,
  runWorkspaceGit,
  workspaceGitFailureKind,
  type ChangedFileStatus,
  type LocalPrChangedFile,
  type LocalPrWorkspaceCheckoutMode,
  type PinnedRepositoryReader,
  type WorkspaceGitDiagnostics,
  type WorkspaceGitFailureKind,
  type WorkspaceGitTimeoutSource,
} from "./repositoryReader.ts";
import type { GitSandboxMode } from "../security/contracts.ts";
import { createCachedPrDiffIndex, ingestListPullRequestFilesResult } from "./reviewDiffIndex.ts";
import {
  allocateWorkspaceResource,
  assertGitRepoPart,
  createGitCredentials,
  assertGitSha,
  enforceObjectStoreByteCap,
  ensureWorkspaceFreeSpaceAfterSweep,
  LOCAL_WORKSPACE_MAX_WORKTREE_FILES,
  READONLY_WORKSPACE_ROOT_PREFIX,
  sweepStaleOwnedWorkspaces,
  type WorkspaceResource,
} from "./workspaceResource.ts";
import { isDeniedWorkspacePath } from "./workspaceVfs.ts";
import {
  buildSymbolIndex,
  isIndexableSourcePath,
  symbolIndexStatus,
  type SymbolIndex,
  type SymbolIndexStatus,
} from "./workspaceSearch.ts";

export type WorkspaceCheckoutMode = LocalPrWorkspaceCheckoutMode | "sparse_fallback";
export type WorkspaceFallbackReason =
  | "fetch_timeout"
  | "fetch_too_large"
  | "git_failed"
  | "git_low_speed";
export type WorkspaceFetchAttempt = {
  readonly checkoutMode: LocalPrWorkspaceCheckoutMode;
  readonly outcome: "succeeded" | "failed";
  readonly errorCode: string | null;
  readonly failureKind: WorkspaceGitFailureKind | null;
  readonly timeoutSource: WorkspaceGitTimeoutSource | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly killed: boolean;
  readonly elapsedMs: number | null;
  readonly stderr: string | null;
};
export type WorkspaceCheckoutTelemetry = {
  readonly mode: WorkspaceCheckoutMode;
  readonly fallbackReason: WorkspaceFallbackReason | null;
  readonly fetchAttempts: readonly WorkspaceFetchAttempt[];
};
export type WorkspaceCheckoutProperties = Readonly<
  Record<string, string | number | boolean | null>
>;

export type LocalPrWorkspace = {
  readonly rootDir: string;
  readonly privateGitDir: string;
  readonly agentCwd: string;
  readonly reader: PinnedRepositoryReader;
  readonly policySnapshot: PolicySnapshot;
  readonly checkoutTelemetry: WorkspaceCheckoutTelemetry;
  readonly warmSymbolIndex?: () => void;
  readonly cleanup: () => Promise<void>;
};

export type PrepareLocalPrWorkspaceParams = {
  readonly installationId?: number;
  readonly repoId?: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly installationToken: string;
  readonly prFiles: ListPullRequestFilesResult;
  readonly repositorySizeKb?: number;
  readonly remoteUrlOverride?: string;
  readonly maxFetchBytes?: number;
  readonly maxWorktreeBytes?: number;
  readonly maxWorktreeFiles?: number;
  readonly fetchTimeoutMs?: number;
  readonly baseSha?: string;
  readonly includePolicySnapshot?: boolean;
  readonly includeSymbolIndex?: boolean;
  readonly sandboxMode?: GitSandboxMode;
};

export type PrRepositoryView = {
  readonly workspace: LocalPrWorkspace;
  readonly preflight: ReviewPreflightMetadata;
  readonly agentCwd: string;
  readonly reused: boolean;
};

export type PreparePrRepositoryViewParams = PrResource & {
  readonly installationId?: number;
  readonly repoId?: number;
  readonly headSha: string;
  readonly gitCredentialAuth: () => Promise<{
    readonly token: string;
    readonly expiresAtTs: number;
  }>;
  readonly prFiles?: ListPullRequestFilesResult;
  readonly pullRequest?: PullRequestForFileList;
  readonly repositorySizeKb?: number;
  readonly baseSha?: string;
  readonly includePolicySnapshot?: boolean;
  readonly includeSymbolIndex?: boolean;
  readonly sandboxMode?: GitSandboxMode;
  readonly prepareWorkspace?: typeof prepareLocalPrWorkspace;
};

const checkoutTelemetryByError = new WeakMap<object, WorkspaceCheckoutTelemetry>();
const PR_HEAD_REF = "pr-head";

export function succeededFetchAttempt(
  checkoutMode: LocalPrWorkspaceCheckoutMode,
  diagnostics: WorkspaceGitDiagnostics,
): WorkspaceFetchAttempt {
  return {
    checkoutMode,
    outcome: "succeeded",
    errorCode: null,
    failureKind: null,
    timeoutSource: null,
    exitCode: diagnostics.exitCode,
    signal: diagnostics.signal,
    killed: diagnostics.killed,
    elapsedMs: diagnostics.elapsedMs,
    stderr: null,
  };
}

export function failedFetchAttempt(
  checkoutMode: LocalPrWorkspaceCheckoutMode,
  error: unknown,
): WorkspaceFetchAttempt {
  const ctx = isAppError(error) ? error.context : {};
  const str = (k: string) => (typeof ctx[k] === "string" ? ctx[k] : null);
  const num = (k: string) =>
    typeof ctx[k] === "number" && Number.isFinite(ctx[k]) ? ctx[k] : null;
  const fk = str("failureKind");
  const ts = str("timeoutSource");
  return {
    checkoutMode,
    outcome: "failed",
    errorCode: isAppError(error) ? error.code : null,
    failureKind:
      fk === "timeout" || fk === "auth" || fk === "missing_ref" || fk === "git" ? fk : null,
    timeoutSource: ts === "process_timer" || ts === "git_low_speed" ? ts : null,
    exitCode: num("exitCode"),
    signal: str("signal"),
    killed: ctx.killed === true,
    elapsedMs: num("elapsedMs"),
    stderr: str("stderr"),
  };
}

function fetchAttemptProperties(prefix: string, a: WorkspaceFetchAttempt) {
  return {
    [`${prefix}git_operation`]: "fetch",
    [`${prefix}git_checkout_mode`]: a.checkoutMode,
    [`${prefix}git_outcome`]: a.outcome,
    [`${prefix}git_error_code`]: a.errorCode,
    [`${prefix}git_error_kind`]: a.failureKind,
    [`${prefix}git_exit_code`]: a.exitCode,
    [`${prefix}git_signal`]: a.signal,
    [`${prefix}git_killed`]: a.killed,
    [`${prefix}git_timeout_source`]: a.timeoutSource,
    [`${prefix}git_elapsed_ms`]: a.elapsedMs,
  };
}

export function workspaceCheckoutProperties(input: {
  readonly telemetry: WorkspaceCheckoutTelemetry;
  readonly reused: boolean;
}): WorkspaceCheckoutProperties {
  const { telemetry, reused } = input;
  const last = telemetry.fetchAttempts.at(-1);
  const fallback = telemetry.fetchAttempts.length > 1 ? telemetry.fetchAttempts[0] : undefined;
  return {
    workspace_checkout_mode: telemetry.mode,
    workspace_fallback_reason: telemetry.fallbackReason,
    workspace_checkout_reused: reused,
    workspace_fetch_attempts: telemetry.fetchAttempts.length,
    ...(last ? fetchAttemptProperties("", last) : {}),
    ...(fallback ? fetchAttemptProperties("fallback_", fallback) : {}),
  };
}

export function workspaceCheckoutTelemetryFromError(
  error: unknown,
): WorkspaceCheckoutTelemetry | undefined {
  return typeof error === "object" && error !== null
    ? checkoutTelemetryByError.get(error)
    : undefined;
}

export function selectLocalPrWorkspaceCheckoutMode(
  repositorySizeKb?: number,
): LocalPrWorkspaceCheckoutMode {
  return repositorySizeKb != null && repositorySizeKb > LOCAL_WORKSPACE_FULL_CLONE_MAX_REPO_KB
    ? "sparse"
    : "full";
}

export async function stripWorkspaceSymlinks(dir: string, depth = 0) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (let i = 0; i < entries.length; i += LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY) {
    await Promise.all(
      entries.slice(i, i + LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY).map(async (entry) => {
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          await rm(full, { force: true });
          return;
        }
        if (depth === 0 && entry.name === ".git" && entry.isDirectory()) return;
        if (entry.isDirectory()) await stripWorkspaceSymlinks(full, depth + 1);
      }),
    );
  }
}

type WorktreeCapBudget = {
  readonly maxBytes: number;
  readonly maxFiles: number;
  bytes: number;
  files: number;
};

type TreeListingEntry = {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly path: string;
};

type LocalWorkspaceGit = (
  args: readonly string[],
  timeoutMs?: number,
  io?: {
    readonly stdin?: Buffer | string;
    readonly extraEnv?: Record<string, string>;
    readonly allowLazyFetch?: boolean;
  },
) => Promise<{ readonly stdout: string }>;

const WORKTREE_BLOB_CHECK_BATCH_SIZE = 2_048;

function parseLsTreeEntries(stdout: string): TreeListingEntry[] {
  const entries: TreeListingEntry[] = [];
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const tab = record.indexOf("\t");
    if (tab <= 0) continue;
    const [mode, type, sha] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (!mode || !type || !sha || path.length === 0) continue;
    entries.push({ mode, type, sha, path });
  }
  return entries;
}

function isOutputLimitedGitError(error: unknown): boolean {
  return (
    isAppError(error) &&
    error.code === "pr_workspace.git_failed" &&
    error.context.outputLimited === true
  );
}

function worktreeCapError(params: {
  readonly files: number;
  readonly bytes: number;
  readonly budget: WorktreeCapBudget;
}): AppError {
  if (params.files > params.budget.maxFiles) {
    return new AppError({
      domain: "pr_workspace",
      kind: "fetch_too_large",
      message: `PR worktree file count (${params.files}) exceeds cap (${params.budget.maxFiles})`,
      context: {
        worktreeFiles: params.files,
        maxWorktreeFiles: params.budget.maxFiles,
        worktreeBytes: params.bytes,
        maxWorktreeBytes: params.budget.maxBytes,
      },
    });
  }
  return new AppError({
    domain: "pr_workspace",
    kind: "fetch_too_large",
    message: `PR uncompressed worktree (${params.bytes} bytes) exceeds cap (${params.budget.maxBytes})`,
    context: {
      worktreeBytes: params.bytes,
      maxWorktreeBytes: params.budget.maxBytes,
      worktreeFiles: params.files,
      maxWorktreeFiles: params.budget.maxFiles,
    },
  });
}

async function listTreeEntriesRecursive(
  git: LocalWorkspaceGit,
  treeish: string,
): Promise<TreeListingEntry[]> {
  try {
    const { stdout } = await git(["ls-tree", "-r", "-z", treeish]);
    return parseLsTreeEntries(stdout);
  } catch (error) {
    if (!isOutputLimitedGitError(error)) throw error;
  }
  const { stdout } = await git(["ls-tree", "-z", treeish]);
  const entries: TreeListingEntry[] = [];
  for (const entry of parseLsTreeEntries(stdout)) {
    if (entry.type === "tree") {
      entries.push(...(await listTreeEntriesRecursive(git, entry.sha)));
    } else {
      entries.push(entry);
    }
  }
  return entries;
}

async function listTreeEntriesForPaths(
  git: LocalWorkspaceGit,
  treeish: string,
  paths: readonly string[],
): Promise<TreeListingEntry[]> {
  const uniquePaths = [...new Set(paths)].toSorted();
  if (uniquePaths.length === 0) return [];
  const entries: TreeListingEntry[] = [];
  for (
    let offset = 0;
    offset < uniquePaths.length;
    offset += LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE
  ) {
    const chunk = uniquePaths
      .slice(offset, offset + LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE)
      .map((path) => `:(literal)${path}`);
    const { stdout } = await git(["ls-tree", "-r", "-z", treeish, "--", ...chunk]);
    entries.push(...parseLsTreeEntries(stdout));
  }
  return entries;
}

async function measureMaterializedTree(params: {
  readonly git: LocalWorkspaceGit;
  readonly treeish: string;
  readonly sparsePaths: readonly string[] | null;
  readonly timeoutMs: number;
  readonly budget: WorktreeCapBudget;
}): Promise<{ readonly fileCount: number; readonly symlinkPaths: readonly string[] }> {
  const entries =
    params.sparsePaths === null
      ? await listTreeEntriesRecursive(params.git, params.treeish)
      : await listTreeEntriesForPaths(params.git, params.treeish, params.sparsePaths);
  let fileCount = 0;
  const blobCounts = new Map<string, number>();
  const symlinkPaths: string[] = [];
  for (const entry of entries) {
    if (entry.mode === "120000") {
      if (
        !entry.path.startsWith("/") &&
        !entry.path.split("/").includes("..") &&
        entry.path.length > 0
      ) {
        symlinkPaths.push(entry.path);
      }
      continue;
    }
    if (entry.type !== "blob") continue;
    fileCount += 1;
    blobCounts.set(entry.sha, (blobCounts.get(entry.sha) ?? 0) + 1);
  }
  if (fileCount > params.budget.maxFiles) {
    throw worktreeCapError({ files: fileCount, bytes: 0, budget: params.budget });
  }
  let totalBytes = 0;
  const uniqueShas = [...blobCounts.keys()].toSorted();
  for (let offset = 0; offset < uniqueShas.length; offset += WORKTREE_BLOB_CHECK_BATCH_SIZE) {
    const batch = uniqueShas.slice(offset, offset + WORKTREE_BLOB_CHECK_BATCH_SIZE);
    const { stdout } = await params.git(
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      params.timeoutMs,
      { stdin: `${batch.join("\n")}\n`, allowLazyFetch: params.sparsePaths !== null },
    );
    const resolved = new Set<string>();
    for (const line of stdout.split("\n")) {
      if (line.length === 0) continue;
      const [sha, type, sizeText] = line.split(" ");
      if (!sha || type !== "blob" || sizeText == null || !/^\d+$/.test(sizeText)) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "git_failed",
          message: "PR worktree blob size query failed",
          context: { blobRecord: line },
        });
      }
      const multiplicity = blobCounts.get(sha);
      if (multiplicity === undefined) continue;
      totalBytes += Number(sizeText) * multiplicity;
      resolved.add(sha);
    }
    if (resolved.size !== batch.length) {
      const missingSha = batch.find((sha) => !resolved.has(sha));
      throw new AppError({
        domain: "pr_workspace",
        kind: "git_failed",
        message: "PR worktree blob size query returned incomplete results",
        context: { missingBlobSha: missingSha },
      });
    }
    if (totalBytes > params.budget.maxBytes) {
      throw worktreeCapError({ files: fileCount, bytes: totalBytes, budget: params.budget });
    }
  }
  return { fileCount, symlinkPaths };
}

async function removeTrackedSymlinks(dir: string, paths: readonly string[]) {
  for (let i = 0; i < paths.length; i += LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY) {
    await Promise.all(
      paths
        .slice(i, i + LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY)
        .map((relPath) => rm(join(dir, relPath), { force: true })),
    );
  }
}

async function prepareCheckedOutTree(
  dir: string,
  budget: WorktreeCapBudget,
  prefix = "",
): Promise<Set<string>> {
  const paths = new Set<string>();
  const entries = await readdir(dir, { withFileTypes: true });
  for (let i = 0; i < entries.length; i += LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY) {
    await Promise.all(
      entries.slice(i, i + LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY).map(async (entry) => {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          await rm(full, { force: true });
          return;
        }
        if (entry.name === ".git") {
          await rm(full, { recursive: true, force: true });
          return;
        }
        if (entry.isDirectory()) {
          for (const p of await prepareCheckedOutTree(full, budget, rel)) paths.add(p);
          return;
        }
        if (entry.isFile()) {
          const info = await lstat(full);
          if (info.isSymbolicLink()) {
            await rm(full, { force: true });
            return;
          }
          budget.files += 1;
          budget.bytes += info.size;
          if (budget.files > budget.maxFiles) {
            throw new AppError({
              domain: "pr_workspace",
              kind: "fetch_too_large",
              message: `PR worktree file count (${budget.files}) exceeds cap (${budget.maxFiles})`,
              context: {
                worktreeFiles: budget.files,
                maxWorktreeFiles: budget.maxFiles,
                worktreeBytes: budget.bytes,
                maxWorktreeBytes: budget.maxBytes,
              },
            });
          }
          if (budget.bytes > budget.maxBytes) {
            throw new AppError({
              domain: "pr_workspace",
              kind: "fetch_too_large",
              message: `PR uncompressed worktree (${budget.bytes} bytes) exceeds cap (${budget.maxBytes})`,
              context: {
                worktreeBytes: budget.bytes,
                maxWorktreeBytes: budget.maxBytes,
                worktreeFiles: budget.files,
                maxWorktreeFiles: budget.maxFiles,
              },
            });
          }
          paths.add(rel);
        }
        await chmod(full, 0o444);
      }),
    );
  }
  await chmod(dir, 0o555);
  return paths;
}

function mapGithubStatus(file: PullRequestFileEntry): LocalPrChangedFile {
  if (file.status === "renamed" || file.status === "copied") {
    return {
      path: file.filename,
      status: file.status,
      ...(file.previousFilename ? { oldPath: file.previousFilename } : {}),
    };
  }
  const status: ChangedFileStatus =
    file.status === "added"
      ? "added"
      : file.status === "removed"
        ? "deleted"
        : file.status === "modified" || file.status === "changed"
          ? "modified"
          : "other";
  return { path: file.filename, status };
}

function assertSafeChangedFilePaths(changedFiles: readonly LocalPrChangedFile[]): void {
  for (const file of changedFiles) {
    const candidates = file.oldPath !== undefined ? [file.path, file.oldPath] : [file.path];
    for (const candidate of candidates) {
      if (candidate.includes("\n") || candidate.endsWith("\r") || candidate.includes("\0")) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "path_traversal",
          message: `Rejected unsafe PR changed filename containing newline or trailing CR`,
          context: { path: candidate },
        });
      }
    }
  }
}

function encodeSparsePatterns(changedFiles: readonly LocalPrChangedFile[]): string {
  assertSafeChangedFilePaths(changedFiles);
  const patterns: string[] = [];
  for (const file of changedFiles) {
    if (file.status === "deleted") continue;
    patterns.push(`/${file.path.replace(/[\\*?[ ]/g, "\\$&")}`);
  }
  return patterns.length > 0 ? `${patterns.join("\n")}\n` : "";
}

function inferTestTransport(
  remoteUrlOverride: string | undefined,
): WorkspaceGitTestTransport | undefined {
  if (remoteUrlOverride === undefined) return undefined;
  if (/^https:\/\//i.test(remoteUrlOverride)) return undefined;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(remoteUrlOverride)) {
    return "http_loopback";
  }
  return "local_file";
}

function sparseFallbackReason(error: unknown): WorkspaceFallbackReason | null {
  if (
    !isAppError(error) ||
    error.context.spawnErrorCode != null ||
    error.context.cleanup === "failed" ||
    error.context.cleanup === "still_alive"
  ) {
    return null;
  }
  if (error.code === "pr_workspace.fetch_too_large") {
    return typeof error.context.operation === "string" ? "fetch_too_large" : null;
  }
  if (error.context.operation !== "fetch") return null;
  if (error.code === "pr_workspace.fetch_timeout") return "fetch_timeout";
  if (error.code !== "pr_workspace.git_failed") return null;
  const fk = workspaceGitFailureKind(error);
  if (fk === "git") return "git_failed";
  return fk === "timeout" && error.context.timeoutSource === "git_low_speed"
    ? "git_low_speed"
    : null;
}

export async function cleanupStaleLocalPrWorkspaces(
  options: { readonly staleAgeSeconds?: number } = {},
) {
  const staleAgeSeconds = options.staleAgeSeconds ?? LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS;
  await sweepStaleOwnedWorkspaces({ staleAgeSeconds });
}

export async function prepareLocalPrWorkspace(
  params: PrepareLocalPrWorkspaceParams,
): Promise<LocalPrWorkspace> {
  assertGitRepoPart(params.owner, "owner");
  assertGitRepoPart(params.repo, "repo");
  assertGitSha(params.headSha, "headSha");
  await ensureWorkspaceFreeSpaceAfterSweep(
    tmpdir(),
    LOCAL_WORKSPACE_MIN_FREE_SPACE_BYTES,
    "Insufficient free space for local PR workspace",
    () => cleanupStaleLocalPrWorkspaces(),
  );

  const resource = await allocateWorkspaceResource({
    prefix: READONLY_WORKSPACE_ROOT_PREFIX,
    installationToken: params.installationToken,
    createCredentials: createGitCredentials,
  });
  const plannedMode = selectLocalPrWorkspaceCheckoutMode(params.repositorySizeKb);
  const recorder = {
    mode: plannedMode as WorkspaceCheckoutMode,
    fallbackReason: null as WorkspaceFallbackReason | null,
    fetchAttempts: [] as WorkspaceFetchAttempt[],
  };
  try {
    return await buildLocalWorkspace(params, resource, plannedMode, recorder);
  } catch (error) {
    if (typeof error === "object" && error !== null) {
      checkoutTelemetryByError.set(error, {
        mode: recorder.mode,
        fallbackReason: recorder.fallbackReason,
        fetchAttempts: [...recorder.fetchAttempts],
      });
    }
    await resource.release();
    throw error;
  }
}

async function buildLocalWorkspace(
  params: PrepareLocalPrWorkspaceParams,
  resource: WorkspaceResource,
  plannedMode: LocalPrWorkspaceCheckoutMode,
  recorder: {
    mode: WorkspaceCheckoutMode;
    fallbackReason: WorkspaceFallbackReason | null;
    fetchAttempts: WorkspaceFetchAttempt[];
  },
): Promise<LocalPrWorkspace> {
  const { owner, repo, prNumber, headSha, prFiles } = params;
  const privateGitDir = join(resource.rootDir, "private");
  const agentCwd = join(resource.rootDir, "agent");
  const remoteUrl = params.remoteUrlOverride ?? `https://github.com/${owner}/${repo}.git`;
  const fetchTimeoutMs = params.fetchTimeoutMs ?? LOCAL_WORKSPACE_FETCH_TIMEOUT_MS;
  const maxFetchBytes = params.maxFetchBytes ?? LOCAL_WORKSPACE_MAX_FETCH_BYTES;
  const maxWorktreeBytes = params.maxWorktreeBytes ?? maxFetchBytes;
  const maxWorktreeFiles = params.maxWorktreeFiles ?? LOCAL_WORKSPACE_MAX_WORKTREE_FILES;
  const testTransport = inferTestTransport(params.remoteUrlOverride);
  const changedFiles = prFiles.files.map(mapGithubStatus);
  const changedFileByPath = new Map(changedFiles.map((f) => [f.path, f]));
  const encodedSparse = encodeSparsePatterns(changedFiles);
  let sparsePatterns: string | null = plannedMode === "sparse" ? encodedSparse : null;

  const diffIndex = createCachedPrDiffIndex();
  const patchByPath = new Map<string, string>();
  const patchOmittedByCapPaths = new Set<string>();
  ingestListPullRequestFilesResult(diffIndex, {
    truncated: prFiles.truncated,
    files: prFiles.files.map((file) => {
      if (file.patchOmitted) patchOmittedByCapPaths.add(file.filename);
      else if (file.patch != null) patchByPath.set(file.filename, file.patch);
      return {
        filename: file.filename,
        patch: file.patchOmitted || !file.patch ? undefined : file.patch,
        patchOmitted: file.patchOmitted === true || !file.patch,
        additions: file.additions,
        deletions: file.deletions,
      };
    }),
  });

  const currentMode = (): LocalPrWorkspaceCheckoutMode =>
    sparsePatterns == null ? "full" : "sparse";
  const git = (
    args: readonly string[],
    timeoutMs = LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
    io?: {
      readonly stdin?: Buffer | string;
      readonly extraEnv?: Record<string, string>;
      readonly allowLazyFetch?: boolean;
    },
  ) =>
    runWorkspaceGit(args, {
      gitDir: privateGitDir,
      cwd: privateGitDir,
      timeoutMs,
      httpAuth:
        resource.credentials.token != null
          ? { remoteUrl, token: resource.credentials.token }
          : undefined,
      allowLazyFetch: io?.allowLazyFetch,
      workTree: agentCwd,
      checkoutMode: currentMode(),
      objectStoreByteLimit: { objectsDir: join(privateGitDir, "objects"), maxBytes: maxFetchBytes },
      redactSecrets: [params.installationToken],
      stdin: io?.stdin,
      extraEnv: io?.extraEnv,
      sandboxMode: params.sandboxMode,
      testTransport,
    });

  const initAndMaterialize = async () => {
    await mkdir(privateGitDir, { recursive: true });
    await mkdir(agentCwd, { recursive: true });
    await git(["init"], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
    await git(["remote", "add", "origin", remoteUrl], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
    const mode = currentMode();
    try {
      try {
        const { diagnostics } = await git(
          [
            "-c",
            `http.lowSpeedLimit=${LOCAL_WORKSPACE_FETCH_LOW_SPEED_LIMIT_BYTES}`,
            "-c",
            `http.lowSpeedTime=${LOCAL_WORKSPACE_FETCH_LOW_SPEED_TIME_SECONDS}`,
            "fetch",
            "--no-tags",
            "--depth=1",
            ...(mode === "sparse" ? ["--filter=blob:none"] : []),
            "--no-recurse-submodules",
            "origin",
            `+refs/pull/${prNumber}/head:refs/heads/${PR_HEAD_REF}`,
          ],
          fetchTimeoutMs,
        );
        recorder.fetchAttempts.push(succeededFetchAttempt(mode, diagnostics));
        const fetchWarnThresholdMs = Math.ceil(
          fetchTimeoutMs * LOCAL_WORKSPACE_FETCH_SLOW_WARN_RATIO,
        );
        if (diagnostics.elapsedMs >= fetchWarnThresholdMs) {
          logWarn("local_pr_workspace_fetch_slow", {
            owner,
            repo,
            pr: prNumber,
            headSha,
            checkoutMode: mode,
            elapsedMs: diagnostics.elapsedMs,
            fetchTimeoutMs,
            utilizationPct: Math.round((diagnostics.elapsedMs / fetchTimeoutMs) * 100),
          });
        }
      } catch (error) {
        recorder.fetchAttempts.push(failedFetchAttempt(mode, error));
        throw error;
      }
      if (sparsePatterns != null) {
        await git(["config", "core.sparseCheckout", "true"], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
        await git(["config", "core.sparseCheckoutCone", "false"], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
        await writeFile(join(privateGitDir, "info", "sparse-checkout"), sparsePatterns);
      }
      const sparsePaths =
        mode === "sparse"
          ? changedFiles.filter((file) => file.status !== "deleted").map((file) => file.path)
          : null;
      const measurement = await measureMaterializedTree({
        git,
        treeish: PR_HEAD_REF,
        sparsePaths,
        timeoutMs: fetchTimeoutMs,
        budget: {
          maxBytes: maxWorktreeBytes,
          maxFiles: maxWorktreeFiles,
          bytes: 0,
          files: 0,
        },
      });
      await git(["checkout", "-f", PR_HEAD_REF], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
      await removeTrackedSymlinks(agentCwd, measurement.symlinkPaths);
    } catch (error) {
      if (isAppError(error) && error.code === "pr_workspace.fetch_too_large") {
        const idx = recorder.fetchAttempts.findLastIndex(
          (a) => a.checkoutMode === mode && a.outcome === "succeeded",
        );
        if (idx >= 0) recorder.fetchAttempts[idx] = failedFetchAttempt(mode, error);
      }
      throw error;
    }
  };

  try {
    await initAndMaterialize();
  } catch (error) {
    const fallbackReason = sparsePatterns == null ? sparseFallbackReason(error) : null;
    const fullAttempt = recorder.fetchAttempts[0];
    if (!fallbackReason || !fullAttempt) throw error;
    const { outcome: _, ...attemptCtx } = fullAttempt;
    logWarn("local_pr_workspace_sparse_fallback", {
      owner,
      repo,
      pr: prNumber,
      headSha,
      fallbackReason,
      ...attemptCtx,
    });
    recorder.mode = "sparse_fallback";
    recorder.fallbackReason = fallbackReason;
    sparsePatterns = encodedSparse;
    await rm(agentCwd, { recursive: true, force: true });
    await rm(privateGitDir, { recursive: true, force: true });
    try {
      await initAndMaterialize();
    } catch (sparseError) {
      if (isAppError(sparseError)) {
        const kind =
          sparseError.code === "pr_workspace.fetch_timeout"
            ? "fetch_timeout"
            : sparseError.code === "pr_workspace.git_failed"
              ? "git_failed"
              : sparseError.code === "pr_workspace.fetch_too_large"
                ? "fetch_too_large"
                : null;
        if (kind) {
          throw new AppError({
            domain: "pr_workspace",
            kind,
            message: sparseError.message,
            context: { ...sparseError.context, fallback: attemptCtx },
          });
        }
      }
      throw sparseError;
    }
  }

  const { stdout: fetchedHead } = await git(["rev-parse", "HEAD"]);
  if (fetchedHead.trim().toLowerCase() !== headSha.toLowerCase()) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "head_sha_mismatch",
      message: `Fetched PR head ${fetchedHead.trim()} does not match expected headSha ${headSha}`,
      context: { fetchedHead: fetchedHead.trim(), headSha },
    });
  }

  const policySnapshot: PolicySnapshot =
    params.includePolicySnapshot === false
      ? { kind: "skipped" }
      : await readBasePolicySnapshot({
          baseSha: params.baseSha,
          git,
          timeoutMs: fetchTimeoutMs,
          cacheKey: { repoKey: remoteUrl, maxFetchBytes },
        });
  await enforceObjectStoreByteCap(join(privateGitDir, "objects"), maxFetchBytes);
  await resource.credentials.cleanup();
  const checkoutPaths = await prepareCheckedOutTree(agentCwd, {
    maxBytes: maxWorktreeBytes,
    maxFiles: maxWorktreeFiles,
    bytes: 0,
    files: 0,
  });
  const sortedCheckoutPaths = [...checkoutPaths].toSorted();

  const indexablePaths = sortedCheckoutPaths.filter(
    (path) => isIndexableSourcePath(path) && !isDeniedWorkspacePath(path),
  );
  let symbolIndex: SymbolIndex | null = null;
  let symbolIndexBuilding = false;
  let symbolIndexDisposed = false;
  let symbolIndexController: AbortController | null = null;
  let symbolIndexTimeout: ReturnType<typeof setTimeout> | null = null;
  let symbolIndexPending: Promise<SymbolIndexStatus> | null = null;

  const startSymbolIndexBuild = (): Promise<SymbolIndexStatus> => {
    if (symbolIndexDisposed) return Promise.resolve({ available: false });
    if (symbolIndexPending != null) return symbolIndexPending;
    symbolIndexBuilding = true;
    const controller = new AbortController();
    symbolIndexController = controller;
    const timeout = setTimeout(() => {
      controller.abort();
    }, LOCAL_WORKSPACE_SYMBOL_INDEX_BUILD_TIMEOUT_MS);
    unrefTimer(timeout);
    symbolIndexTimeout = timeout;
    symbolIndexPending = buildSymbolIndex(
      indexablePaths,
      (p) => {
        if (symbolIndexDisposed || !checkoutPaths.has(p)) return Promise.resolve(null);
        return readRepositorySource(agentCwd, p, LOCAL_WORKSPACE_MAX_FILE_BYTES).catch(
          (error: unknown) => {
            if (isAppError(error) && error.code === "pr_workspace.sensitive_path") return null;
            throw error;
          },
        );
      },
      {
        maxSymbols: LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_SYMBOLS,
        maxFileBytes: LOCAL_WORKSPACE_MAX_FILE_BYTES,
        signal: controller.signal,
      },
    )
      .then(
        (built) => {
          if (!symbolIndexDisposed) symbolIndex = built;
          return symbolIndexStatus(symbolIndex);
        },
        (error: unknown) => {
          symbolIndex = null;
          if (!symbolIndexDisposed) {
            const code = errorCode(error);
            logWarn("local_pr_workspace_symbol_index_failed", {
              owner,
              repo,
              pr: prNumber,
              headSha,
              message: errorMessage(error),
              ...(code != null ? { errorCode: code } : {}),
            });
          }
          return { available: false } as const;
        },
      )
      .finally(() => {
        symbolIndexBuilding = false;
        if (symbolIndexTimeout === timeout) {
          clearTimeout(timeout);
          symbolIndexTimeout = null;
        }
      });
    return symbolIndexPending;
  };

  if (params.includeSymbolIndex !== false) {
    void startSymbolIndexBuild();
  }

  const readerResource = createPinnedRepositoryReader({
    agentCwd,
    privateGitDir,
    headSha,
    checkoutPaths,
    sortedCheckoutPaths,
    checkoutMode: currentMode(),
    changedFiles,
    changedFileByPath,
    diffIndex,
    patchByPath,
    patchOmittedByCapPaths,
    objectStoreByteLimit: { objectsDir: join(privateGitDir, "objects"), maxBytes: maxFetchBytes },
    sandboxMode: params.sandboxMode,
    symbolIndexSource: {
      get: () => symbolIndex,
      isBuilding: () => symbolIndexBuilding,
      whenReady: startSymbolIndexBuild,
    },
    stats: {
      truncated: prFiles.truncated,
      totalChanges: prFiles.totalChanges,
      fileCount: changedFiles.length,
      warning: prFiles.warning,
    },
  });

  return {
    rootDir: resource.rootDir,
    privateGitDir,
    agentCwd,
    reader: readerResource.reader,
    policySnapshot,
    checkoutTelemetry: {
      mode: recorder.mode,
      fallbackReason: recorder.fallbackReason,
      fetchAttempts: [...recorder.fetchAttempts],
    },
    warmSymbolIndex: () => {
      void startSymbolIndexBuild();
    },
    cleanup: async () => {
      symbolIndexDisposed = true;
      symbolIndex = null;
      symbolIndexBuilding = false;
      if (symbolIndexTimeout != null) {
        clearTimeout(symbolIndexTimeout);
        symbolIndexTimeout = null;
      }
      symbolIndexController?.abort();
      readerResource.dispose();
      if (symbolIndexPending != null) {
        await symbolIndexPending;
      }
      await resource.release();
    },
  };
}

type CachedView = Omit<PrRepositoryView, "reused"> & { readonly cleanup: () => Promise<void> };
type ViewCacheEntry = {
  refcount: number;
  view: CachedView | null;
  prepare: Promise<CachedView> | null;
  releaseTimer: ReturnType<typeof setTimeout> | null;
};

const viewCache = new Map<string, ViewCacheEntry>();

function viewCacheKey(
  p: Pick<
    PreparePrRepositoryViewParams,
    | "installationId"
    | "repoId"
    | "owner"
    | "repo"
    | "prNumber"
    | "headSha"
    | "repositorySizeKb"
    | "baseSha"
    | "includePolicySnapshot"
  >,
): string {
  const policyKey =
    p.includePolicySnapshot === false ? "policy:skipped" : (p.baseSha ?? "base:missing");
  const tenantPrefix = `${p.installationId ?? "inst:none"}:${p.repoId ?? "repo:none"}`;
  return `${tenantPrefix}:${p.owner}/${p.repo}#${p.prNumber}:${p.headSha}:${selectLocalPrWorkspaceCheckoutMode(p.repositorySizeKb)}:${policyKey}`;
}

export async function withPrRepositoryView<T>(
  params: PreparePrRepositoryViewParams,
  fn: (view: PrRepositoryView) => Promise<T>,
): Promise<T> {
  const key = viewCacheKey(params);
  let entry = viewCache.get(key);
  if (!entry) {
    entry = { refcount: 0, view: null, prepare: null, releaseTimer: null };
    viewCache.set(key, entry);
  }
  if (entry.releaseTimer) {
    clearTimeout(entry.releaseTimer);
    entry.releaseTimer = null;
  }
  entry.refcount += 1;
  const reused = entry.view != null || entry.prepare != null;

  const release = () => {
    const current = viewCache.get(key);
    if (!current) return;
    current.refcount -= 1;
    if (current.refcount > 0) return;
    if (!current.view) {
      viewCache.delete(key);
      current.prepare = null;
      return;
    }
    const view = current.view;
    current.releaseTimer = setTimeout(() => {
      if (current.refcount > 0) return;
      viewCache.delete(key);
      current.view = null;
      current.prepare = null;
      void view.cleanup().catch((error: unknown) => {
        logWarn("pr_repository_view_cleanup_failed", {
          owner: params.owner,
          repo: params.repo,
          pr: params.prNumber,
          headSha: params.headSha,
          message: errorMessage(error),
        });
      });
    }, PR_REPOSITORY_VIEW_RELEASE_GRACE_MS);
    unrefTimer(current.releaseTimer);
  };

  try {
    let cached = entry.view;
    if (!cached) {
      let prepare = entry.prepare;
      if (!prepare) {
        prepare = (async (): Promise<CachedView> => {
          const { token, expiresAtTs } = await params.gitCredentialAuth();
          if (params.prFiles) assertPullRequestFilesHeadSha(params.prFiles, params.headSha);
          const canonicalLimits = {
            maxPrFilesListed: MAX_PR_FILES_LISTED,
            maxPrFilesPatchBytes: MAX_PR_FILES_PATCH_BYTES,
          };
          const prFiles =
            params.prFiles &&
            isCanonicalPullRequestFiles(params.prFiles, {
              owner: params.owner,
              repo: params.repo,
              pullNumber: params.prNumber,
              limits: canonicalLimits,
            })
              ? params.prFiles
              : await fetchPullRequestFiles(
                  token,
                  params.owner,
                  params.repo,
                  params.prNumber,
                  canonicalLimits,
                  params.pullRequest,
                  expiresAtTs,
                );
          assertPullRequestFilesHeadSha(prFiles, params.headSha);
          const workspace = await (params.prepareWorkspace ?? prepareLocalPrWorkspace)({
            owner: params.owner,
            repo: params.repo,
            prNumber: params.prNumber,
            headSha: params.headSha,
            installationToken: token,
            prFiles,
            repositorySizeKb: params.repositorySizeKb,
            baseSha: params.baseSha,
            includePolicySnapshot: params.includePolicySnapshot,
            includeSymbolIndex: params.includeSymbolIndex,
            sandboxMode: params.sandboxMode,
          });
          return {
            workspace,
            preflight: buildReviewPreflightMetadataFromWorkspace(workspace),
            agentCwd: workspace.agentCwd,
            cleanup: () => workspace.cleanup(),
          };
        })()
          .then((view) => {
            entry.view = view;
            return view;
          })
          .catch((error) => {
            entry.prepare = null;
            throw error;
          });
        entry.prepare = prepare;
      }
      cached = await prepare;
    }
    if (params.includeSymbolIndex !== false) {
      cached.workspace.warmSymbolIndex?.();
    }
    return await fn({
      workspace: cached.workspace,
      preflight: cached.preflight,
      agentCwd: cached.agentCwd,
      reused,
    });
  } finally {
    release();
  }
}
