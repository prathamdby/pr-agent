import { isAppError } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import {
  AGENT_INSTRUCTION_FILENAMES,
  isAllowlistedPolicyPath,
  LOCAL_WORKSPACE_FETCH_LOW_SPEED_LIMIT_BYTES,
  LOCAL_WORKSPACE_FETCH_LOW_SPEED_TIME_SECONDS,
  MAX_AGENT_INSTRUCTION_FILE_BYTES,
  MAX_POLICY_SNAPSHOT_CACHE_BYTES,
  MAX_POLICY_SNAPSHOT_CACHE_ENTRIES,
  MAX_REPO_POLICY_FILE_BYTES,
  MAX_REPO_POLICY_FILES,
  REPO_POLICY_DIRNAME,
} from "../settings/index.ts";
import { workspaceGitFailureKind } from "./repositoryReader.ts";

const POLICY_BASE_REF = "refs/pr-agent/policy-base";
const BASE_SHA = /^[0-9a-f]{40,64}$/;
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const INSTRUCTION_FILENAMES: ReadonlySet<string> = new Set(AGENT_INSTRUCTION_FILENAMES);
const NO_LAZY_FETCH = { GIT_NO_LAZY_FETCH: "1" } as const;
const POLICY_FETCH_FLAGS = [
  "-c",
  `http.lowSpeedLimit=${LOCAL_WORKSPACE_FETCH_LOW_SPEED_LIMIT_BYTES}`,
  "-c",
  `http.lowSpeedTime=${LOCAL_WORKSPACE_FETCH_LOW_SPEED_TIME_SECONDS}`,
] as const;

export type PolicySnapshotFile = {
  readonly path: string;
  readonly blobSha: string;
  readonly body: string;
};

export type PolicySnapshotDrop = {
  readonly path: string;
  readonly reason: "non_regular_mode" | "over_cap";
};

export type PolicySnapshotUnavailableReason =
  | "missing_base_sha"
  | "fetch_failed"
  | "blob_read_failed";

export type PolicySnapshot =
  | {
      readonly kind: "ok";
      readonly baseSha: string;
      readonly files: readonly PolicySnapshotFile[];
      readonly drops: readonly PolicySnapshotDrop[];
    }
  | { readonly kind: "absent"; readonly baseSha: string }
  | { readonly kind: "skipped" }
  | {
      readonly kind: "unavailable";
      readonly reason: PolicySnapshotUnavailableReason;
      readonly baseSha?: string;
    };

type WorkspaceGit = (
  args: readonly string[],
  timeoutMs?: number,
  io?: { readonly stdin?: Buffer | string; readonly extraEnv?: Record<string, string> },
) => Promise<{ readonly stdout: string; readonly stdoutBuffer?: Buffer }>;

const byPath = <T extends { readonly path: string }>(a: T, b: T) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function unavailable(
  reason: PolicySnapshotUnavailableReason,
  baseSha: string | undefined,
  error?: unknown,
): PolicySnapshot {
  const failureKind = error == null ? null : workspaceGitFailureKind(error);
  logWarn("repo_policy_snapshot_unavailable", {
    reason,
    ...(baseSha ? { baseSha } : {}),
    ...(failureKind ? { failureKind } : {}),
  });
  return baseSha ? { kind: "unavailable", reason, baseSha } : { kind: "unavailable", reason };
}

function parseBatchBodies(stdout: Buffer, oids: readonly string[]): Map<string, Buffer> {
  const bodies = new Map<string, Buffer>();
  let offset = 0;
  for (const expectedSha of oids) {
    const nl = stdout.indexOf(0x0a, offset);
    if (nl < 0) throw new Error("blob body");
    const parts = stdout.subarray(offset, nl).toString("utf8").split(" ");
    const byteLength = Number(parts[2]);
    if (
      parts.length !== 3 ||
      parts[0] !== expectedSha ||
      parts[1] !== "blob" ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0
    ) {
      throw new Error("blob body");
    }
    const start = nl + 1;
    const end = start + byteLength;
    if (end > stdout.length || stdout[end] !== 0x0a) throw new Error("blob body");
    bodies.set(expectedSha, stdout.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== stdout.length) throw new Error("blob body");
  return bodies;
}

export type PolicySnapshotCacheKey = {
  readonly repoKey: string;
  readonly maxFetchBytes: number;
};

type CacheablePolicySnapshot = Extract<PolicySnapshot, { readonly kind: "ok" | "absent" }>;

type CachedPolicySnapshotEntry = {
  readonly snapshot: CacheablePolicySnapshot;
  readonly bytes: number;
};

const policySnapshotCache = new Map<string, CachedPolicySnapshotEntry>();
let policySnapshotCacheBytes = 0;

function policySnapshotCacheKeyString(cacheKey: PolicySnapshotCacheKey, baseSha: string): string {
  return `${cacheKey.repoKey}\0${baseSha.toLowerCase()}\0${cacheKey.maxFetchBytes}`;
}

function estimatePolicySnapshotBytes(snapshot: CacheablePolicySnapshot): number {
  if (snapshot.kind === "absent") return 0;
  let bytes = 0;
  for (const file of snapshot.files) {
    bytes += Buffer.byteLength(file.path, "utf8") + Buffer.byteLength(file.body, "utf8");
  }
  return bytes;
}

function setPolicySnapshotCache(key: string, value: CacheablePolicySnapshot): void {
  const bytes = estimatePolicySnapshotBytes(value);
  if (bytes > MAX_POLICY_SNAPSHOT_CACHE_BYTES) return;
  const existing = policySnapshotCache.get(key);
  if (existing) {
    policySnapshotCache.delete(key);
    policySnapshotCacheBytes -= existing.bytes;
  }
  while (
    policySnapshotCache.size >= MAX_POLICY_SNAPSHOT_CACHE_ENTRIES ||
    policySnapshotCacheBytes + bytes > MAX_POLICY_SNAPSHOT_CACHE_BYTES
  ) {
    const oldest = policySnapshotCache.entries().next().value;
    if (oldest === undefined) break;
    policySnapshotCache.delete(oldest[0]);
    policySnapshotCacheBytes -= oldest[1].bytes;
  }
  policySnapshotCache.set(key, { snapshot: value, bytes });
  policySnapshotCacheBytes += bytes;
}

export function clearBasePolicySnapshotCache(): void {
  policySnapshotCache.clear();
  policySnapshotCacheBytes = 0;
}

export async function readBasePolicySnapshot(params: {
  readonly baseSha: string | undefined;
  readonly git: WorkspaceGit;
  readonly timeoutMs: number;
  readonly cacheKey?: PolicySnapshotCacheKey;
}): Promise<PolicySnapshot> {
  const baseSha = params.baseSha;
  if (!baseSha || !BASE_SHA.test(baseSha)) return unavailable("missing_base_sha", undefined);
  const key = params.cacheKey ? policySnapshotCacheKeyString(params.cacheKey, baseSha) : null;
  if (key != null) {
    const cached = policySnapshotCache.get(key);
    if (cached) {
      setPolicySnapshotCache(key, cached.snapshot);
      return cached.snapshot;
    }
  }
  const snapshot = await loadBasePolicySnapshot({
    baseSha,
    git: params.git,
    timeoutMs: params.timeoutMs,
  });
  if (key != null && (snapshot.kind === "ok" || snapshot.kind === "absent")) {
    setPolicySnapshotCache(key, snapshot);
  }
  return snapshot;
}

async function loadBasePolicySnapshot(params: {
  readonly baseSha: string;
  readonly git: WorkspaceGit;
  readonly timeoutMs: number;
}): Promise<PolicySnapshot> {
  const baseSha = params.baseSha;
  try {
    await params.git(
      [
        ...POLICY_FETCH_FLAGS,
        "fetch",
        "--no-tags",
        "--depth=1",
        "--filter=blob:none",
        "--no-recurse-submodules",
        "origin",
        `${baseSha}:${POLICY_BASE_REF}`,
      ],
      params.timeoutMs,
    );
  } catch (error) {
    if (isAppError(error) && error.code === "pr_workspace.fetch_too_large") throw error;
    return unavailable("fetch_failed", baseSha, error);
  }

  try {
    const listed = await params.git(
      [
        "ls-tree",
        "-r",
        "-z",
        POLICY_BASE_REF,
        "--",
        ...AGENT_INSTRUCTION_FILENAMES,
        REPO_POLICY_DIRNAME,
      ],
      params.timeoutMs,
    );
    const drops: PolicySnapshotDrop[] = [];
    const instructionCandidates: { readonly path: string; readonly blobSha: string }[] = [];
    const ruleCandidates: { readonly path: string; readonly blobSha: string }[] = [];
    let allowlisted = 0;
    for (const record of listed.stdout.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab <= 0) continue;
      const meta = record.slice(0, tab).split(" ");
      const mode = meta[0];
      const blobSha = meta[2];
      const path = record.slice(tab + 1);
      if (!mode || !blobSha || !path || !isAllowlistedPolicyPath(path)) continue;
      allowlisted += 1;
      if (!REGULAR_FILE_MODES.has(mode)) {
        drops.push({ path, reason: "non_regular_mode" });
      } else if (INSTRUCTION_FILENAMES.has(path)) {
        instructionCandidates.push({ path, blobSha });
      } else {
        ruleCandidates.push({ path, blobSha });
      }
    }

    const sortedRuleCandidates = ruleCandidates.toSorted(byPath);
    for (const excess of sortedRuleCandidates.slice(MAX_REPO_POLICY_FILES)) {
      drops.push({ path: excess.path, reason: "over_cap" });
    }
    const candidates = [
      ...instructionCandidates,
      ...sortedRuleCandidates.slice(0, MAX_REPO_POLICY_FILES),
    ];

    const prefetchOids = [...new Set(candidates.map((c) => c.blobSha))];
    if (prefetchOids.length > 0) {
      await params.git(
        [
          ...POLICY_FETCH_FLAGS,
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "origin",
          "--stdin",
        ],
        params.timeoutMs,
        { stdin: `${prefetchOids.join("\n")}\n` },
      );
    }

    if (allowlisted === 0) return { kind: "absent", baseSha };
    if (candidates.length === 0)
      return { kind: "ok", baseSha, files: [], drops: drops.toSorted(byPath) };

    const checked = await params.git(
      ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      params.timeoutMs,
      { stdin: `${prefetchOids.join("\n")}\n`, extraEnv: NO_LAZY_FETCH },
    );
    const sizes = new Map<string, number>();
    for (const line of checked.stdout.split("\n")) {
      if (!line) continue;
      const parts = line.split(" ");
      const size = Number(parts[2]);
      if (
        parts.length !== 3 ||
        parts[1] !== "blob" ||
        !parts[0] ||
        !Number.isSafeInteger(size) ||
        size < 0
      ) {
        throw new Error("blob size");
      }
      sizes.set(parts[0], size);
    }

    const inCap = candidates.filter((c) => {
      const size = sizes.get(c.blobSha);
      if (size == null) throw new Error("blob size");
      const cap = INSTRUCTION_FILENAMES.has(c.path)
        ? MAX_AGENT_INSTRUCTION_FILE_BYTES
        : MAX_REPO_POLICY_FILE_BYTES;
      if (size > cap) {
        drops.push({ path: c.path, reason: "over_cap" });
        return false;
      }
      return true;
    });

    const files: PolicySnapshotFile[] = [];
    const batchOids = [...new Set(inCap.map((c) => c.blobSha))];
    if (batchOids.length > 0) {
      const batched = await params.git(["cat-file", "--batch"], params.timeoutMs, {
        stdin: `${batchOids.join("\n")}\n`,
        extraEnv: NO_LAZY_FETCH,
      });
      if (!batched.stdoutBuffer) throw new Error("blob body");
      const bodies = parseBatchBodies(batched.stdoutBuffer, batchOids);
      for (const c of inCap) {
        const body = bodies.get(c.blobSha);
        if (!body) throw new Error("blob body");
        files.push({ path: c.path, blobSha: c.blobSha, body: body.toString("utf8") });
      }
    }
    return { kind: "ok", baseSha, files: files.toSorted(byPath), drops: drops.toSorted(byPath) };
  } catch (error) {
    if (isAppError(error) && error.code === "pr_workspace.fetch_too_large") throw error;
    return unavailable("blob_read_failed", baseSha, error);
  }
}
