import { relative, resolve, sep } from "node:path";
import {
  readBudgetedWorkspaceTextFile,
  refuseWorkspaceTextFileRead,
} from "../agent/tools/readWorkspaceTextFile.ts";
import { AppError, isAppError } from "../errors/appError.ts";
import type { GitSandboxMode } from "../security/contracts.ts";
import { redactOutboundSecrets } from "../security/redact.ts";
import {
  LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
  LOCAL_WORKSPACE_GIT_MAX_BUFFER_BYTES,
  LOCAL_WORKSPACE_GIT_STDERR_DIAGNOSTIC_CHARS,
  LOCAL_WORKSPACE_GREP_CONCURRENCY,
  LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE,
  LOCAL_WORKSPACE_MAX_DIFF_BYTES,
  LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS,
} from "../settings/index.ts";
import {
  execHardenedGitProcess,
  parseGitSandboxMode,
  POST_FETCH_READ_GIT_OPERATIONS,
  type GitHttpAuth,
  type WorkspaceGitTestTransport,
} from "./gitGateway.ts";
import type { GitObjectStoreByteLimit, GitProcessResult } from "./gitProcess.ts";
import type { CachedPrDiffIndex } from "./reviewDiffIndex.ts";
import {
  openCanonicalWorkspaceFile,
  readFromPinnedHandle,
  resolveCanonicalWorkspacePath,
} from "./workspaceVfs.ts";
import {
  createWorkspaceSearch,
  querySymbolIndex,
  querySymbolsInFile,
  symbolIndexStatus,
  type PathSymbolEntry,
  type SymbolIndex,
  type SymbolIndexEntry,
  type SymbolIndexStatus,
  type WorkspaceFileSearchParams,
  type WorkspaceFileSearchResult,
} from "./workspaceSearch.ts";

export type ChangedFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "other";
export type LocalPrWorkspaceCheckoutMode = "full" | "sparse";
export type LocalPrChangedFile = {
  readonly path: string;
  readonly status: ChangedFileStatus;
  readonly oldPath?: string;
};

export type CheckoutCoverage = {
  readonly mode: "full" | "sparse";
  readonly pathsInCheckout: number;
  readonly changedFileCount: number;
  readonly changeSetTruncated: boolean;
  readonly searchTruncated?: boolean;
  readonly warning?: string;
};

const PATCH_BYTE_CAP_DIFF = "[patch omitted: exceeds configured PR patch byte cap]";

export type WorkspacePathDiff =
  | {
      readonly availability: "available";
      readonly reason: null | "workspace_diff_byte_cap";
      readonly diff: string;
    }
  | {
      readonly availability: "unchanged";
      readonly reason: "absent_from_complete_change_set" | "matches_head";
      readonly diff: "";
    }
  | {
      readonly availability: "unavailable";
      readonly reason: "upstream_patch_missing" | "upstream_patch_empty" | "change_set_truncated";
      readonly diff: "";
    }
  | {
      readonly availability: "unavailable";
      readonly reason: "patch_byte_cap";
      readonly diff: typeof PATCH_BYTE_CAP_DIFF;
    }
  | {
      readonly availability: "unavailable";
      readonly reason: "rename_previous_path";
      readonly diff: "";
      readonly currentPath: string;
    };

export type GitGrepWorkspaceParams = {
  readonly query: string;
  readonly queries?: readonly string[];
  readonly maxResults: number;
  readonly maxOutputBytes?: number;
  readonly paths?: readonly string[];
  readonly excludePaths?: readonly string[];
};
type GitGrepWorkspaceMatch = {
  readonly path: string;
  readonly line: number;
  readonly text: string;
};
export type GitGrepWorkspaceResult = {
  readonly matches: readonly GitGrepWorkspaceMatch[];
  readonly truncated: boolean;
};

export type PathPolicy = {
  readonly allows: (path: string) => boolean;
  readonly assertDiff: (path: string) => string;
  readonly resolveRead: (path: string) => Promise<string>;
  readonly allowsSearch: (path: string) => Promise<boolean>;
};

export type RepositoryReader = {
  readonly agentCwd: string;
  readonly readSource: (path: string, maxFileBytes: number) => Promise<string | null>;
  readonly readFile: (
    path: string,
    policy: PathPolicy,
    opts: Parameters<typeof readBudgetedWorkspaceTextFile>[1],
  ) => ReturnType<typeof readBudgetedWorkspaceTextFile>;
  readonly refuseFile: (
    path: string,
    policy: PathPolicy,
    maxFileBytes: number,
  ) => ReturnType<typeof refuseWorkspaceTextFileRead>;
  readonly grepLiteral: (params: GitGrepWorkspaceParams) => Promise<GitGrepWorkspaceResult>;
  readonly getDiffForPath: (path: string) => Promise<WorkspacePathDiff>;
};

export type PinnedRepositoryReader = RepositoryReader & {
  readonly headSha: string;
  readonly changedFiles: readonly LocalPrChangedFile[];
  readonly changedFileByPath: ReadonlyMap<string, LocalPrChangedFile>;
  readonly checkoutPaths: ReadonlySet<string>;
  readonly sortedCheckoutPaths: readonly string[];
  readonly checkoutMode: LocalPrWorkspaceCheckoutMode;
  readonly diffIndex: CachedPrDiffIndex;
  readonly stats: {
    readonly truncated: boolean;
    readonly totalChanges: number;
    readonly fileCount: number;
    readonly warning?: string;
  };
  readonly getBlameForPath: (path: string) => Promise<string>;
  readonly isPathInCheckout: (path: string) => boolean;
  readonly getCoverage: () => CheckoutCoverage;
  readonly findFiles: (params: WorkspaceFileSearchParams) => Promise<WorkspaceFileSearchResult>;
  readonly lookupSymbol: (name: string, maxResults?: number) => readonly SymbolIndexEntry[];
  readonly lookupSymbolsInFile?: (path: string) => readonly PathSymbolEntry[];
  readonly getSymbolIndexStatus: () => SymbolIndexStatus;
  readonly whenSymbolIndexReady?: () => Promise<SymbolIndexStatus>;
};

export type SymbolIndexSource = {
  readonly get: () => SymbolIndex | null;
  readonly isBuilding: () => boolean;
  readonly whenReady: () => Promise<SymbolIndexStatus>;
};

const WORKSPACE_GIT_OPERATIONS = [
  "add",
  "blame",
  "cat-file",
  "checkout",
  "commit",
  "config",
  "diff",
  "fetch",
  "grep",
  "init",
  "ls-tree",
  "push",
  "remote",
  "reset",
  "rev-parse",
  "status",
] as const;

export type WorkspaceGitOperation = (typeof WORKSPACE_GIT_OPERATIONS)[number] | "other";
export type WorkspaceGitFailureKind = "timeout" | "auth" | "missing_ref" | "git";
export type WorkspaceGitTimeoutSource = "process_timer" | "git_low_speed";

export type WorkspaceGitOptions = {
  cwd: string;
  gitDir?: string;
  extraEnv?: Record<string, string>;
  stdin?: Buffer | string;
  timeoutMs: number;
  httpAuth?: GitHttpAuth;
  allowLazyFetch?: boolean;
  workTree?: string;
  processCwd?: string;
  maxBufferBytes?: number;
  checkoutMode?: LocalPrWorkspaceCheckoutMode;
  objectStoreByteLimit?: GitObjectStoreByteLimit;
  redactSecrets?: readonly string[];
  sandboxMode?: GitSandboxMode;
  execPaths?: readonly string[];
  testTransport?: WorkspaceGitTestTransport;
};

export type WorkspaceGitDiagnostics = {
  readonly operation: WorkspaceGitOperation;
  readonly checkoutMode: LocalPrWorkspaceCheckoutMode | null;
  readonly elapsedMs: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly killed: boolean;
  readonly timeoutSource: WorkspaceGitTimeoutSource | null;
};

const WRITE_OR_FETCH_BYTE_LIMIT_OPS: ReadonlySet<WorkspaceGitOperation> = new Set([
  "add",
  "checkout",
  "commit",
  "fetch",
]);
const SPARSE_READ_BYTE_LIMIT_OPS: ReadonlySet<WorkspaceGitOperation> = new Set([
  "blame",
  "cat-file",
  "diff",
  "grep",
  "ls-tree",
]);

function requiresObjectStoreByteLimit(
  operation: WorkspaceGitOperation,
  checkoutMode: LocalPrWorkspaceCheckoutMode | undefined,
): boolean {
  if (WRITE_OR_FETCH_BYTE_LIMIT_OPS.has(operation)) return true;
  return SPARSE_READ_BYTE_LIMIT_OPS.has(operation) && checkoutMode !== "full";
}
const GIT_LOW_SPEED_RE = /Operation too slow|Operation timed out|curl 28\b/i;
const GIT_AUTH_RE =
  /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Invalid username or password|returned error: 40[13]\b|Permission denied \(publickey|Write access to repository not granted|repository '[^']*' not found/i;
const GIT_MISSING_REF_RE =
  /couldn't find remote ref|no such remote ref|fatal: invalid refspec|not our ref|unadvertised object/i;
const CREDENTIAL_URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi;

export function buildCheckoutCoverage(workspace: {
  readonly checkoutMode: LocalPrWorkspaceCheckoutMode;
  readonly checkoutPaths: ReadonlySet<string>;
  readonly changedFiles: readonly { readonly path: string }[];
  readonly stats: { readonly truncated: boolean; readonly warning?: string };
  readonly searchTruncated?: boolean;
}): CheckoutCoverage {
  return {
    mode: workspace.checkoutMode,
    pathsInCheckout: workspace.checkoutPaths.size,
    changedFileCount: workspace.changedFiles.length,
    changeSetTruncated: workspace.stats.truncated,
    ...(workspace.searchTruncated ? { searchTruncated: true } : {}),
    ...(workspace.stats.warning ? { warning: workspace.stats.warning } : {}),
  };
}

export function assertWorkspacePath(root: string, requestedPath: string): string {
  const resolved = resolve(root, requestedPath);
  if (
    requestedPath.startsWith("/") ||
    requestedPath.split("/").includes("..") ||
    (!resolved.startsWith(root + sep) && resolved !== root)
  ) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Path traversal attempt detected: ${requestedPath}`,
      context: { path: requestedPath },
    });
  }
  return resolved;
}

export async function assertContainedWorkspacePath(
  root: string,
  requestedPath: string,
): Promise<string> {
  const fullPath = assertWorkspacePath(root, requestedPath);
  try {
    await resolveCanonicalWorkspacePath(root, requestedPath, { enforcePolicy: false });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return fullPath;
    }
    throw error;
  }
  return fullPath;
}

function workspaceGitOperation(args: readonly string[]): WorkspaceGitOperation {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-c" || arg === "-C") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return WORKSPACE_GIT_OPERATIONS.find((op) => op === arg) ?? "other";
  }
  return "other";
}

function redactGitStderr(raw: string, limited: boolean, secrets: readonly string[]): string {
  const clipped = limited ? raw.slice(0, Math.max(0, raw.lastIndexOf("\n") + 1)) : raw;
  let out = clipped.split("\0").join("");
  for (const secret of [...secrets].toSorted((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  const clean = redactOutboundSecrets(out.replace(CREDENTIAL_URL_RE, "$1[redacted]@"));
  if (clean.length <= LOCAL_WORKSPACE_GIT_STDERR_DIAGNOSTIC_CHARS) return clean.trimEnd();
  const tail = clean.slice(-LOCAL_WORKSPACE_GIT_STDERR_DIAGNOSTIC_CHARS);
  const nl = tail.indexOf("\n");
  return (nl < 0 ? "" : tail.slice(nl + 1)).trimEnd();
}

function classifyGitFailure(result: GitProcessResult, stderr: string): WorkspaceGitFailureKind {
  if (result.timedOut) return "timeout";
  if (result.spawnErrorCode != null || result.outputLimited) return "git";
  if (GIT_LOW_SPEED_RE.test(stderr)) return "timeout";
  if (GIT_AUTH_RE.test(stderr)) return "auth";
  if (GIT_MISSING_REF_RE.test(stderr)) return "missing_ref";
  return "git";
}

function workspaceGitFailure(
  result: GitProcessResult,
  operation: WorkspaceGitOperation,
  opts: WorkspaceGitOptions,
): AppError {
  const rawStderr = result.stderr.toString("utf8");
  const stderr = redactGitStderr(rawStderr, result.stderrLimited, opts.redactSecrets ?? []);
  const failureKind = classifyGitFailure(result, rawStderr);
  const timeoutSource: WorkspaceGitTimeoutSource | null =
    failureKind === "timeout" ? (result.timedOut ? "process_timer" : "git_low_speed") : null;
  const diagnostics: WorkspaceGitDiagnostics = {
    operation,
    checkoutMode: opts.checkoutMode ?? null,
    elapsedMs: result.elapsedMs,
    exitCode: result.exitCode,
    signal: result.signal,
    killed: result.killed,
    timeoutSource,
  };
  if (result.byteLimitExceeded && opts.objectStoreByteLimit) {
    const objectStoreBytes = result.objectStoreBytes ?? opts.objectStoreByteLimit.maxBytes + 1;
    return new AppError({
      domain: "pr_workspace",
      kind: "fetch_too_large",
      message: `PR fetch object store (${objectStoreBytes} bytes) exceeds LOCAL_WORKSPACE_MAX_FETCH_BYTES (${opts.objectStoreByteLimit.maxBytes})`,
      context: {
        ...diagnostics,
        objectStoreBytes,
        maxFetchBytes: opts.objectStoreByteLimit.maxBytes,
        cleanup: result.cleanup,
        ...(result.cleanupErrorCode != null ? { cleanupErrorCode: result.cleanupErrorCode } : {}),
        stderr,
      },
    });
  }
  const context = {
    ...diagnostics,
    failureKind,
    cleanup: result.cleanup,
    stderr,
    ...(result.spawnErrorCode != null ? { spawnErrorCode: result.spawnErrorCode } : {}),
    ...(result.outputLimited ? { outputLimited: true } : {}),
    ...(result.cleanupErrorCode != null ? { cleanupErrorCode: result.cleanupErrorCode } : {}),
    ...(result.objectStoreMonitorErrorCode != null
      ? { objectStoreMonitorErrorCode: result.objectStoreMonitorErrorCode }
      : {}),
  };
  if (result.timedOut && operation === "fetch") {
    return new AppError({
      domain: "pr_workspace",
      kind: "fetch_timeout",
      message: `git fetch timed out after ${opts.timeoutMs} ms`,
      context,
    });
  }
  const status =
    result.exitCode != null
      ? `exit code ${result.exitCode}`
      : `signal ${result.signal ?? "unknown"}`;
  const message =
    result.spawnErrorCode != null
      ? `git ${operation} could not start (${result.spawnErrorCode})`
      : result.timedOut
        ? `git ${operation} timed out after ${opts.timeoutMs} ms`
        : result.outputLimited
          ? `git ${operation} exceeded its output limit`
          : failureKind === "git"
            ? `git ${operation} failed with ${status}`
            : `git ${operation} failed with ${status} (${failureKind})`;
  return new AppError({ domain: "pr_workspace", kind: "git_failed", message, context });
}

function startWorkspaceGit(
  args: readonly string[],
  opts: WorkspaceGitOptions,
): Promise<GitProcessResult> {
  const op = workspaceGitOperation(args);
  const allowLazyFetch = opts.allowLazyFetch === true;
  const noLazyFetch = !allowLazyFetch && POST_FETCH_READ_GIT_OPERATIONS.has(op);
  const isRemoteTransfer =
    op === "fetch" || op === "checkout" || (allowLazyFetch && op === "cat-file");
  const cwd = opts.processCwd ?? opts.cwd;
  const isReadOnlyOp = noLazyFetch;
  const readOnlyPaths: string[] = [];
  const writablePaths: string[] = [];
  if (isReadOnlyOp) {
    readOnlyPaths.push(cwd);
    if (opts.gitDir) readOnlyPaths.push(opts.gitDir);
    if (opts.workTree) readOnlyPaths.push(opts.workTree);
  } else {
    writablePaths.push(cwd);
    if (opts.gitDir) writablePaths.push(opts.gitDir);
    if (opts.workTree) writablePaths.push(opts.workTree);
  }
  return execHardenedGitProcess({
    args,
    cwd,
    baseEnv: process.env,
    extraEnv: opts.extraEnv,
    noLazyFetch,
    gitDir: opts.gitDir,
    workTree: opts.workTree,
    httpAuth: isRemoteTransfer ? opts.httpAuth : undefined,
    stdin: opts.stdin,
    timeoutMs: opts.timeoutMs,
    maxBufferBytes: opts.maxBufferBytes ?? LOCAL_WORKSPACE_GIT_MAX_BUFFER_BYTES,
    objectStoreByteLimit: requiresObjectStoreByteLimit(op, opts.checkoutMode)
      ? opts.objectStoreByteLimit
      : undefined,
    sandboxMode: opts.sandboxMode ?? parseGitSandboxMode(process.env.GIT_SANDBOX_MODE),
    execPaths: opts.execPaths,
    readOnlyPaths,
    writablePaths,
    testTransport: isRemoteTransfer ? opts.testTransport : undefined,
  }).then(({ result }) => result);
}

function isCleanExit(result: GitProcessResult): boolean {
  return (
    result.exitCode === 0 &&
    !result.timedOut &&
    !result.aborted &&
    !result.outputLimited &&
    !result.byteLimitExceeded &&
    result.objectStoreMonitorErrorCode == null &&
    result.spawnErrorCode == null &&
    result.cleanup !== "failed" &&
    result.cleanup !== "still_alive"
  );
}

export async function runWorkspaceGit(args: readonly string[], opts: WorkspaceGitOptions) {
  const operation = workspaceGitOperation(args);
  const result = await startWorkspaceGit(args, opts);
  if (!isCleanExit(result)) throw workspaceGitFailure(result, operation, opts);
  return {
    stdout: result.stdout.toString("utf8"),
    stdoutBuffer: result.stdout,
    stderr: result.stderr.toString("utf8"),
    diagnostics: {
      operation,
      checkoutMode: opts.checkoutMode ?? null,
      elapsedMs: result.elapsedMs,
      exitCode: result.exitCode,
      signal: result.signal,
      killed: result.killed,
      timeoutSource: null,
    } satisfies WorkspaceGitDiagnostics,
  };
}

export function workspaceGitFailureKind(error: unknown): WorkspaceGitFailureKind | null {
  if (
    !isAppError(error) ||
    (error.code !== "pr_workspace.fetch_timeout" && error.code !== "pr_workspace.git_failed")
  ) {
    return null;
  }
  const kind = error.context.failureKind;
  return kind === "timeout" || kind === "auth" || kind === "missing_ref" || kind === "git"
    ? kind
    : "git";
}

function appendGitGrepMatches(matches: GitGrepWorkspaceMatch[], stdout: string): void {
  let offset = 0;
  while (offset < stdout.length) {
    const pathEnd = stdout.indexOf("\0", offset);
    if (pathEnd < 0) break;
    const lineEnd = stdout.indexOf("\0", pathEnd + 1);
    if (lineEnd < 0) break;
    const textEnd = stdout.indexOf("\n", lineEnd + 1);
    const line = Number(stdout.slice(pathEnd + 1, lineEnd));
    const text = textEnd < 0 ? stdout.slice(lineEnd + 1) : stdout.slice(lineEnd + 1, textEnd);
    if (Number.isInteger(line) && line > 0) {
      matches.push({ path: stdout.slice(offset, pathEnd), line, text });
    }
    offset = textEnd < 0 ? stdout.length : textEnd + 1;
  }
}

export type ConcurrencyLimiter = <T>(run: () => Promise<T>) => Promise<T>;

export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  const max = Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 1);
  let active = 0;
  const waiters: Array<() => void> = [];
  const release = () => {
    const next = waiters.shift();
    if (next !== undefined) {
      next();
      return;
    }
    active -= 1;
  };
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((wake) => {
        waiters.push(wake);
      });
    } else {
      active += 1;
    }
    try {
      return await run();
    } finally {
      release();
    }
  };
}

const defaultGitGrepLimiter = createConcurrencyLimiter(LOCAL_WORKSPACE_GREP_CONCURRENCY);
const multiQueryGrepFns = new WeakSet<RepositoryReader["grepLiteral"]>();

export function supportsMultiQueryGrep(fn: RepositoryReader["grepLiteral"]): boolean {
  return multiQueryGrepFns.has(fn);
}

export async function gitGrepWorkspace(
  workspace: { readonly privateGitDir: string; readonly agentCwd: string },
  params: GitGrepWorkspaceParams & {
    readonly timeoutMs: number;
    readonly checkoutMode?: LocalPrWorkspaceCheckoutMode;
    readonly objectStoreByteLimit?: GitObjectStoreByteLimit;
    readonly runLimited?: ConcurrencyLimiter;
  },
): Promise<GitGrepWorkspaceResult> {
  if (params.paths?.length === 0) return { matches: [], truncated: false };
  const runLimited = params.runLimited ?? defaultGitGrepLimiter;
  const chunks: string[][] = [];
  if (!params.paths) {
    if (params.excludePaths?.length) {
      chunks.push([".", ...params.excludePaths.map((p) => `:(exclude,literal)${p}`)]);
    } else {
      chunks.push(["."]);
    }
  } else {
    for (let i = 0; i < params.paths.length; i += LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE) {
      chunks.push(
        params.paths
          .slice(i, i + LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE)
          .map((p) => `:(literal)${p}`),
      );
    }
  }
  const patternArgs = (params.queries?.length ? params.queries : [params.query]).flatMap(
    (pattern) => ["-e", pattern],
  );
  const matches: GitGrepWorkspaceMatch[] = [];
  let truncated = false;
  let outputBytes = 0;
  for (const pathspecs of chunks) {
    const opts: WorkspaceGitOptions = {
      cwd: workspace.privateGitDir,
      gitDir: workspace.privateGitDir,
      timeoutMs: params.timeoutMs,
      workTree: workspace.agentCwd,
      processCwd: workspace.agentCwd,
      maxBufferBytes:
        params.maxOutputBytes == null
          ? undefined
          : Math.max(params.maxOutputBytes - outputBytes, 1),
      checkoutMode: params.checkoutMode,
      objectStoreByteLimit: params.objectStoreByteLimit,
    };
    const result = await runLimited(() =>
      startWorkspaceGit(["grep", "-nF", "-I", "-z", ...patternArgs, "--", ...pathspecs], opts),
    );
    let chunkTruncated = false;
    if (isCleanExit(result)) {
      appendGitGrepMatches(matches, result.stdout.toString("utf8"));
      outputBytes += result.stdout.length;
    } else if (
      result.exitCode === 1 &&
      !result.timedOut &&
      !result.outputLimited &&
      !result.byteLimitExceeded &&
      result.objectStoreMonitorErrorCode == null &&
      result.spawnErrorCode == null &&
      result.stderr.length === 0
    ) {
      continue;
    } else if (
      result.outputLimited &&
      !result.timedOut &&
      !result.aborted &&
      !result.byteLimitExceeded &&
      result.objectStoreMonitorErrorCode == null &&
      result.cleanup !== "failed" &&
      result.cleanup !== "still_alive" &&
      !result.stderrLimited
    ) {
      appendGitGrepMatches(matches, result.stdout.toString("utf8"));
      outputBytes += result.stdout.length;
      chunkTruncated = true;
    } else {
      throw workspaceGitFailure(result, "grep", opts);
    }
    if (
      chunkTruncated ||
      matches.length > params.maxResults ||
      (params.maxOutputBytes != null && outputBytes >= params.maxOutputBytes)
    ) {
      truncated = true;
      break;
    }
  }
  return { matches, truncated };
}

export async function readRepositorySource(
  root: string,
  path: string,
  maxFileBytes: number,
): Promise<string | null> {
  const opened = await openCanonicalWorkspaceFile({
    rootDir: root,
    relativePath: path,
  });
  if (opened === null) return null;
  try {
    if (!opened.stat.isFile() || opened.stat.size > maxFileBytes) return null;
    const { buffer, truncated } = await readFromPinnedHandle(opened.handle, maxFileBytes);
    if (truncated || buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) return null;
    return buffer.toString("utf8");
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

function filesystemReader(
  root: string,
): Pick<RepositoryReader, "readSource" | "readFile" | "refuseFile"> {
  return {
    readSource: (path, maxFileBytes) => readRepositorySource(root, path, maxFileBytes),
    readFile: async (path, policy, opts) =>
      readBudgetedWorkspaceTextFile(await policy.resolveRead(path), opts),
    refuseFile: async (path, policy, maxFileBytes) =>
      refuseWorkspaceTextFileRead(await policy.resolveRead(path), maxFileBytes),
  };
}

export function createPinnedRepositoryReader(params: {
  readonly agentCwd: string;
  readonly privateGitDir: string;
  readonly headSha: string;
  readonly checkoutPaths: ReadonlySet<string>;
  readonly sortedCheckoutPaths: readonly string[];
  readonly checkoutMode: LocalPrWorkspaceCheckoutMode;
  readonly changedFiles: readonly LocalPrChangedFile[];
  readonly changedFileByPath: ReadonlyMap<string, LocalPrChangedFile>;
  readonly diffIndex: CachedPrDiffIndex;
  readonly stats: PinnedRepositoryReader["stats"];
  readonly patchByPath: ReadonlyMap<string, string>;
  readonly patchOmittedByCapPaths: ReadonlySet<string>;
  readonly objectStoreByteLimit?: GitObjectStoreByteLimit;
  readonly sandboxMode?: GitSandboxMode;
  readonly symbolIndex?: SymbolIndex | null;
  readonly symbolIndexSource?: SymbolIndexSource;
}): { readonly reader: PinnedRepositoryReader; readonly dispose: () => void } {
  const {
    agentCwd,
    privateGitDir,
    headSha,
    checkoutPaths,
    sortedCheckoutPaths,
    checkoutMode,
    changedFiles,
    changedFileByPath,
    diffIndex,
    stats,
    patchByPath,
    patchOmittedByCapPaths,
    objectStoreByteLimit,
  } = params;
  let disposed = false;
  let staticSymbolIndex = params.symbolIndex ?? null;
  const symbolIndexSource = params.symbolIndexSource;
  const currentSymbolIndex = () =>
    disposed ? null : symbolIndexSource ? symbolIndexSource.get() : staticSymbolIndex;
  const currentSymbolIndexStatus = (): SymbolIndexStatus => {
    if (disposed) return { available: false };
    if (symbolIndexSource) {
      return symbolIndexStatus(symbolIndexSource.get(), symbolIndexSource.isBuilding());
    }
    return symbolIndexStatus(staticSymbolIndex);
  };
  const blameCache = new Map<string, Promise<string>>();
  const isPathInCheckout = (path: string) => checkoutPaths.has(path);

  const getDiffForPath = async (path: string): Promise<WorkspacePathDiff> => {
    if (changedFileByPath.has(path)) {
      if (patchOmittedByCapPaths.has(path)) {
        return { availability: "unavailable", reason: "patch_byte_cap", diff: PATCH_BYTE_CAP_DIFF };
      }
      const patch = patchByPath.get(path);
      if (patch == null)
        return { availability: "unavailable", reason: "upstream_patch_missing", diff: "" };
      if (patch.length === 0)
        return { availability: "unavailable", reason: "upstream_patch_empty", diff: "" };
      if (patch.length > LOCAL_WORKSPACE_MAX_DIFF_BYTES) {
        return {
          availability: "available",
          reason: "workspace_diff_byte_cap",
          diff: `${patch.slice(0, LOCAL_WORKSPACE_MAX_DIFF_BYTES)}\n...[diff truncated]`,
        };
      }
      return { availability: "available", reason: null, diff: patch };
    }
    const renamed = changedFiles.find((f) => f.status === "renamed" && f.oldPath === path);
    if (renamed) {
      return {
        availability: "unavailable",
        reason: "rename_previous_path",
        diff: "",
        currentPath: renamed.path,
      };
    }
    return stats.truncated
      ? { availability: "unavailable", reason: "change_set_truncated", diff: "" }
      : { availability: "unchanged", reason: "absent_from_complete_change_set", diff: "" };
  };

  const getBlameForPath = async (path: string): Promise<string> => {
    if (changedFileByPath.get(path)?.status === "deleted" || !isPathInCheckout(path)) return "";
    const cached = blameCache.get(path);
    if (cached !== undefined) return cached;
    const pending = runWorkspaceGit(["blame", "--line-porcelain", headSha, "--", path], {
      cwd: privateGitDir,
      gitDir: privateGitDir,
      workTree: agentCwd,
      timeoutMs: LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
      checkoutMode,
      objectStoreByteLimit,
      sandboxMode: params.sandboxMode,
    }).then(({ stdout }) =>
      stdout.length > LOCAL_WORKSPACE_MAX_DIFF_BYTES
        ? `${stdout.slice(0, LOCAL_WORKSPACE_MAX_DIFF_BYTES)}\n...[blame truncated]`
        : stdout,
    );
    blameCache.set(path, pending);
    try {
      return await pending;
    } catch (error) {
      if (blameCache.get(path) === pending) blameCache.delete(path);
      throw error;
    }
  };

  const workspaceSearch = createWorkspaceSearch({
    sortedCheckoutPaths,
    gitGrep: (grepParams) =>
      gitGrepWorkspace(
        { privateGitDir, agentCwd },
        {
          ...grepParams,
          timeoutMs: LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
          checkoutMode,
          objectStoreByteLimit,
        },
      ),
  });
  multiQueryGrepFns.add(workspaceSearch.search);

  return {
    reader: {
      ...filesystemReader(agentCwd),
      agentCwd,
      headSha,
      changedFiles,
      changedFileByPath,
      checkoutPaths,
      sortedCheckoutPaths,
      checkoutMode,
      diffIndex,
      stats,
      grepLiteral: workspaceSearch.search,
      getDiffForPath,
      getBlameForPath,
      isPathInCheckout,
      getCoverage: () =>
        buildCheckoutCoverage({
          checkoutMode,
          checkoutPaths,
          changedFiles,
          stats: { truncated: stats.truncated, warning: stats.warning },
        }),
      findFiles: workspaceSearch.findFiles,
      lookupSymbol: (name, maxResults = LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS) =>
        querySymbolIndex(currentSymbolIndex(), name, maxResults),
      lookupSymbolsInFile: (path) => querySymbolsInFile(currentSymbolIndex(), path),
      getSymbolIndexStatus: currentSymbolIndexStatus,
      whenSymbolIndexReady: async () => {
        if (disposed) return { available: false };
        return symbolIndexSource ? symbolIndexSource.whenReady() : currentSymbolIndexStatus();
      },
    },
    dispose: () => {
      disposed = true;
      staticSymbolIndex = null;
      blameCache.clear();
    },
  };
}

export function createWritableRepositoryReader(
  root: string,
  objectStoreByteLimit?: GitObjectStoreByteLimit,
): RepositoryReader {
  const opts: WorkspaceGitOptions = {
    cwd: root,
    timeoutMs: LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
    objectStoreByteLimit,
  };
  return {
    ...filesystemReader(root),
    agentCwd: root,
    grepLiteral: (params) =>
      gitGrepWorkspace(
        { privateGitDir: resolve(root, ".git"), agentCwd: root },
        { ...params, timeoutMs: LOCAL_WORKSPACE_FETCH_TIMEOUT_MS, objectStoreByteLimit },
      ),
    getDiffForPath: async (path) => {
      const rel = relative(root, await assertContainedWorkspacePath(root, path));
      const { stdout } = await runWorkspaceGit(["diff", "HEAD", "--", rel], opts);
      if (stdout.length > 0) return { availability: "available", reason: null, diff: stdout };
      const status = await runWorkspaceGit(
        ["status", "--porcelain", "-z", "--untracked-files=all", "--", rel],
        opts,
      );
      if (!status.stdout.split("\0").includes(`?? ${rel}`)) {
        return { availability: "unchanged", reason: "matches_head", diff: "" };
      }
      const res = await startWorkspaceGit(["diff", "--no-index", "--", "/dev/null", rel], opts);
      if (
        res.timedOut ||
        res.aborted ||
        res.outputLimited ||
        res.byteLimitExceeded ||
        res.objectStoreMonitorErrorCode != null ||
        res.spawnErrorCode != null ||
        res.cleanup === "failed" ||
        res.cleanup === "still_alive" ||
        (res.exitCode !== 0 && res.exitCode !== 1)
      ) {
        throw workspaceGitFailure(res, "diff", opts);
      }
      return { availability: "available", reason: null, diff: res.stdout.toString("utf8") };
    },
  };
}
