import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, errorCode, errorMessage } from "../errors/appError.ts";
import { logDebug, logWarn } from "../evlog.ts";
import {
  LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS,
  LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY,
  WORKSPACE_FREE_SPACE_WARN_HEADROOM_RATIO,
} from "../settings/index.ts";
import { isPlainObject } from "../util/typeGuards.ts";

export const GIT_ASKPASS_NAME = "git-askpass.sh";
export const GIT_TOKEN_FILE_NAME = "git-token";
export const READONLY_WORKSPACE_ROOT_PREFIX = "pr-agent-workspace-";
export const LOCAL_WORKSPACE_MAX_WORKTREE_FILES = 100_000;

const WORKSPACE_ROOT_PREFIXES = [READONLY_WORKSPACE_ROOT_PREFIX] as const;
type WorkspaceRootPrefix = (typeof WORKSPACE_ROOT_PREFIXES)[number];
const WORKSPACE_OWNER_MARKER_NAME = ".pr-agent-workspace-owner.json";

export type GitCredentialFiles = {
  readonly askpass: string;
  readonly tokenFile: string;
  readonly cleanup: () => Promise<void>;
};

export type WorkspaceResource = {
  readonly rootDir: string;
  readonly credentials: GitCredentialFiles;
  readonly release: () => Promise<void>;
};

export type ProcessIdentity = {
  readonly uid: number;
  readonly startTimeTicks: string;
};

type WorkspaceOwnerMarker = {
  readonly pid: number;
  readonly heartbeatAtMs: number;
  readonly uid?: number;
  readonly startTimeTicks?: string;
};

const liveWorkspaceRoots = new Set<string>();

function errnoCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "UNKNOWN";
}

function isMissingFsError(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function createGitCredentialFiles(
  rootDir: string,
  token: string,
): Promise<GitCredentialFiles> {
  const askpass = join(rootDir, GIT_ASKPASS_NAME);
  const tokenFile = join(rootDir, GIT_TOKEN_FILE_NAME);
  const script = [
    "#!/bin/sh",
    'token=""',
    'if [ -n "$GIT_TOKEN_FILE" ] && [ -f "$GIT_TOKEN_FILE" ]; then',
    '  token=$(cat "$GIT_TOKEN_FILE")',
    "fi",
    'case "$1" in',
    "  *Username*) printf '%s\\n' x-access-token ;;",
    "  *) printf '%s\\n' \"$token\" ;;",
    "esac",
    "",
  ].join("\n");
  await writeFile(askpass, script, { mode: 0o700 });
  await writeFile(tokenFile, token, { mode: 0o600 });
  return {
    askpass,
    tokenFile,
    cleanup: async () => {
      await rm(askpass, { force: true });
      await rm(tokenFile, { force: true });
    },
  };
}

export async function makeDirectoriesWritable(dir: string) {
  const pending = [dir];
  while (pending.length > 0) {
    const batch = pending.splice(0, LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY);
    const nextDirs = await Promise.all(
      batch.map(async (current) => {
        await chmod(current, 0o755).catch(() => undefined);
        const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
        const childDirs: string[] = [];
        for (const entry of entries) {
          if (entry.isDirectory()) childDirs.push(join(current, entry.name));
        }
        return childDirs;
      }),
    );
    for (const dirs of nextDirs) {
      for (const child of dirs) pending.push(child);
    }
  }
}

export async function objectStoreAllocatedBytes(objectsDir: string): Promise<number> {
  let total = 0;
  const pending = [objectsDir];
  while (pending.length > 0) {
    const dirs = pending.splice(0, LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY);
    const scanned = await Promise.all(
      dirs.map(async (dir) => {
        const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
          if (isMissingFsError(error)) return null;
          throw error;
        });
        const files: string[] = [];
        const childDirs: string[] = [];
        for (const entry of entries ?? []) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) childDirs.push(full);
          else if (entry.isFile()) files.push(full);
        }
        return { files, dirs: childDirs };
      }),
    );
    const files: string[] = [];
    for (const scan of scanned) {
      files.push(...scan.files);
      pending.push(...scan.dirs);
    }
    for (let i = 0; i < files.length; i += LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY) {
      const sizes = await Promise.all(
        files.slice(i, i + LOCAL_WORKSPACE_TREE_WALK_CONCURRENCY).map(async (file) => {
          const info = await lstat(file).catch((error: unknown) => {
            if (isMissingFsError(error)) return null;
            throw error;
          });
          if (!info?.isFile()) return 0;
          return info.blocks > 0 ? info.blocks * 512 : info.size;
        }),
      );
      for (const size of sizes) total += size;
    }
  }
  return total;
}

export function assertObjectStoreWithinCap(objectStoreBytes: number, maxFetchBytes: number) {
  if (objectStoreBytes <= maxFetchBytes) return;
  throw new AppError({
    domain: "pr_workspace",
    kind: "fetch_too_large",
    message: `PR fetch object store (${objectStoreBytes} bytes) exceeds LOCAL_WORKSPACE_MAX_FETCH_BYTES (${maxFetchBytes})`,
    context: { objectStoreBytes, maxFetchBytes },
  });
}

export async function enforceObjectStoreByteCap(objectsDir: string, maxFetchBytes: number) {
  const objectStoreBytes = await objectStoreAllocatedBytes(objectsDir).catch((error: unknown) => {
    throw new AppError({
      domain: "pr_workspace",
      kind: "git_failed",
      message: "PR fetch object store measurement failed",
      context: { objectStoreMonitorErrorCode: errnoCode(error), maxFetchBytes },
    });
  });
  assertObjectStoreWithinCap(objectStoreBytes, maxFetchBytes);
}

export function assertGitSha(value: string, field: string) {
  if (!/^[0-9a-f]{40}$/i.test(value)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "invalid_sha",
      message: `${field} must be a 40-character SHA`,
      context: { field },
    });
  }
}

export function assertGitRepoPart(value: string, field: string) {
  if (!/^[A-Za-z0-9_.-]+$/.test(value)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "unsafe_repo_part",
      message: `${field} is not git-safe`,
      context: { field },
    });
  }
}

export async function ensureWorkspaceFreeSpace(dir: string, minBytes: number, message: string) {
  const fs = await statfs(dir);
  const availableBytes = BigInt(fs.bavail) * BigInt(fs.bsize);
  const requiredBytes = BigInt(minBytes);
  if (availableBytes < requiredBytes) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "insufficient_free_space",
      message,
      context: { minBytes },
    });
  }
  const warnHeadroomBytes =
    requiredBytes +
    (requiredBytes * BigInt(Math.round(WORKSPACE_FREE_SPACE_WARN_HEADROOM_RATIO * 100))) / 100n;
  if (availableBytes < warnHeadroomBytes) {
    logWarn("workspace_free_space_low", {
      dir,
      availableBytes: Number(availableBytes),
      minBytes,
    });
  }
}

export async function ensureWorkspaceFreeSpaceAfterSweep(
  dir: string,
  minBytes: number,
  message: string,
  sweep: () => Promise<void>,
) {
  try {
    await ensureWorkspaceFreeSpace(dir, minBytes, message);
  } catch (error) {
    if (!(error instanceof AppError && error.code === "pr_workspace.insufficient_free_space")) {
      throw error;
    }
    logWarn("workspace_free_space_sweep_triggered", { dir, minBytes });
    await sweep();
    await ensureWorkspaceFreeSpace(dir, minBytes, message);
  }
}

export async function statIfPresent(path: string) {
  return stat(path).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  });
}

function isPidAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function parseLinuxProcStatStartTime(statContent: string): string | null {
  const closeParen = statContent.lastIndexOf(")");
  if (closeParen < 0) return null;
  const rest = statContent.slice(closeParen + 1).trim();
  if (rest.length === 0) return null;
  const fields = rest.split(/\s+/);
  const startTime = fields[19];
  return startTime != null && /^\d+$/.test(startTime) ? startTime : null;
}

export async function readProcessIdentityDefault(pid: number): Promise<ProcessIdentity | null> {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const [procDirStat, statContent] = await Promise.all([
      stat(`/proc/${pid}`),
      readFile(`/proc/${pid}/stat`, "utf8"),
    ]);
    const startTimeTicks = parseLinuxProcStatStartTime(statContent);
    if (startTimeTicks === null) return null;
    return { uid: procDirStat.uid, startTimeTicks };
  } catch {
    return null;
  }
}

function ownerMarkerPath(rootDir: string): string {
  return join(rootDir, WORKSPACE_OWNER_MARKER_NAME);
}

async function readOwnerMarker(rootDir: string): Promise<WorkspaceOwnerMarker | null> {
  const raw = await readFile(ownerMarkerPath(rootDir), "utf8").catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  });
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    const { pid, heartbeatAtMs, uid, startTimeTicks } = parsed;
    if (
      typeof pid === "number" &&
      Number.isInteger(pid) &&
      pid > 0 &&
      typeof heartbeatAtMs === "number" &&
      Number.isFinite(heartbeatAtMs)
    ) {
      const validUid =
        typeof uid === "number" && Number.isInteger(uid) && uid >= 0 ? uid : undefined;
      const validStartTime =
        typeof startTimeTicks === "string" && /^\d+$/.test(startTimeTicks)
          ? startTimeTicks
          : undefined;
      return {
        pid,
        heartbeatAtMs,
        ...(validUid !== undefined ? { uid: validUid } : {}),
        ...(validStartTime !== undefined ? { startTimeTicks: validStartTime } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function isLiveOwner(
  marker: WorkspaceOwnerMarker | null,
  nowMs: number,
  staleAgeMs: number,
  isPidAlive: (pid: number) => boolean,
  readProcessIdentity: (pid: number) => Promise<ProcessIdentity | null>,
  enforceProcIdentity: boolean,
): Promise<boolean> {
  if (marker == null) return false;
  if (nowMs - marker.heartbeatAtMs <= staleAgeMs) return true;
  if (!isPidAlive(marker.pid)) return false;
  const needsIdentityCheck =
    enforceProcIdentity || marker.uid !== undefined || marker.startTimeTicks !== undefined;
  if (!needsIdentityCheck) return true;
  const identity = await readProcessIdentity(marker.pid);
  if (identity === null) return false;
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (marker.uid !== undefined) {
    if (identity.uid !== marker.uid) return false;
  } else if (currentUid !== undefined && identity.uid !== currentUid) {
    return false;
  }
  if (marker.startTimeTicks !== undefined && identity.startTimeTicks !== marker.startTimeTicks) {
    return false;
  }
  return true;
}

async function removeWorkspaceRoot(rootDir: string) {
  await makeDirectoriesWritable(rootDir);
  await rm(rootDir, { recursive: true, force: true });
}

export async function allocateWorkspaceResource(params: {
  readonly prefix: WorkspaceRootPrefix;
  readonly installationToken: string;
  readonly createCredentials?: (rootDir: string, token: string) => Promise<GitCredentialFiles>;
  readonly removeRoot?: (rootDir: string) => Promise<void>;
  readonly nowMs?: () => number;
  readonly heartbeatIntervalMs?: number;
}): Promise<WorkspaceResource> {
  if (!(WORKSPACE_ROOT_PREFIXES as readonly string[]).includes(params.prefix)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "unsafe_root_prefix",
      message: "Workspace temp-root prefix is not a known owned prefix",
      context: { prefix: params.prefix },
    });
  }
  const nowMs = params.nowMs ?? Date.now;
  const createCredentials = params.createCredentials ?? createGitCredentialFiles;
  const removeRoot = params.removeRoot ?? removeWorkspaceRoot;
  const heartbeatIntervalMs =
    params.heartbeatIntervalMs ??
    Math.min(
      30_000,
      Math.max(1_000, Math.floor((LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS * 1000) / 12)),
    );

  const rootDir = await mkdtemp(join(tmpdir(), params.prefix));
  let released = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let credentials: GitCredentialFiles | undefined;

  const isReleased = () => released;
  const logCleanupError = (step: string, error: unknown) => {
    const code = errorCode(error);
    logDebug("workspace_cleanup_failed", {
      rootDir,
      step,
      message: errorMessage(error),
      ...(code != null ? { errorCode: code } : {}),
    });
  };
  const selfIdentity = await readProcessIdentityDefault(process.pid);
  const selfUid =
    selfIdentity?.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const writeHeartbeat = async () => {
    if (isReleased()) return;
    const target = ownerMarkerPath(rootDir);
    const temp = `${target}.${process.pid}.tmp`;
    const payload: WorkspaceOwnerMarker = {
      pid: process.pid,
      heartbeatAtMs: nowMs(),
      ...(selfUid !== undefined ? { uid: selfUid } : {}),
      ...(selfIdentity !== null ? { startTimeTicks: selfIdentity.startTimeTicks } : {}),
    };
    await writeFile(temp, `${JSON.stringify(payload)}\n`, {
      mode: 0o600,
    });
    await rename(temp, target);
    if (isReleased()) {
      await rm(target, { force: true }).catch((error: unknown) => {
        logCleanupError("owner_marker_post_release", error);
      });
    }
  };

  const release = async () => {
    if (released) return;
    released = true;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    liveWorkspaceRoots.delete(rootDir);
    await rm(ownerMarkerPath(rootDir), { force: true }).catch((error: unknown) => {
      logCleanupError("owner_marker", error);
    });
    if (credentials) {
      await credentials.cleanup().catch((error: unknown) => {
        logCleanupError("credentials", error);
      });
    } else {
      await rm(join(rootDir, GIT_ASKPASS_NAME), { force: true }).catch((error: unknown) => {
        logCleanupError("askpass", error);
      });
      await rm(join(rootDir, GIT_TOKEN_FILE_NAME), { force: true }).catch((error: unknown) => {
        logCleanupError("token_file", error);
      });
    }
    await removeRoot(rootDir).catch((error: unknown) => {
      logCleanupError("remove_root", error);
    });
  };

  try {
    await writeHeartbeat();
    liveWorkspaceRoots.add(rootDir);
    heartbeat = setInterval(() => {
      void writeHeartbeat().catch((error: unknown) => {
        const code = errorCode(error);
        logWarn("workspace_owner_heartbeat_failed", {
          rootDir,
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
        });
      });
    }, heartbeatIntervalMs);
    heartbeat.unref();
    credentials = await createCredentials(rootDir, params.installationToken);
    return { rootDir, credentials, release };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function sweepStaleOwnedWorkspaces(
  options: {
    readonly nowMs?: number;
    readonly isPidAlive?: (pid: number) => boolean;
    readonly readProcessIdentity?: (pid: number) => Promise<ProcessIdentity | null>;
    readonly staleAgeSeconds?: number;
  } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const isPidAlive = options.isPidAlive ?? isPidAliveDefault;
  const readProcessIdentity = options.readProcessIdentity ?? readProcessIdentityDefault;
  const enforceProcIdentity =
    options.readProcessIdentity !== undefined ||
    (options.isPidAlive === undefined && process.platform === "linux");
  const staleAgeMs = (options.staleAgeSeconds ?? LOCAL_WORKSPACE_STALE_CLEANUP_AGE_SECONDS) * 1000;
  const tmp = tmpdir();

  for (const entry of await readdir(tmp, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !WORKSPACE_ROOT_PREFIXES.some((prefix) => entry.name.startsWith(prefix))
    ) {
      continue;
    }
    const full = join(tmp, entry.name);
    if (liveWorkspaceRoots.has(full)) continue;
    const entryStat = await statIfPresent(full);
    if (!entryStat || nowMs - entryStat.mtimeMs <= staleAgeMs) continue;
    const readMarker = () =>
      readOwnerMarker(full).catch((error: unknown) => {
        const code = errorCode(error);
        logDebug("workspace_stale_sweep_marker_read_failed", {
          rootDir: full,
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
        });
        return null;
      });
    const marker = await readMarker();
    if (
      await isLiveOwner(
        marker,
        nowMs,
        staleAgeMs,
        isPidAlive,
        readProcessIdentity,
        enforceProcIdentity,
      )
    ) {
      continue;
    }
    const latest = await readMarker();
    if (
      liveWorkspaceRoots.has(full) ||
      (await isLiveOwner(
        latest,
        nowMs,
        staleAgeMs,
        isPidAlive,
        readProcessIdentity,
        enforceProcIdentity,
      ))
    ) {
      continue;
    }
    await removeWorkspaceRoot(full).catch((error: unknown) => {
      const code = errorCode(error);
      logDebug("workspace_stale_sweep_remove_failed", {
        rootDir: full,
        message: errorMessage(error),
        ...(code != null ? { errorCode: code } : {}),
      });
    });
  }
}
