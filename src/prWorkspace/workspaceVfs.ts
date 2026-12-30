import { constants as fsConstants, lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { AppError, errorCode, throwIfAborted } from "../errors/appError.ts";
import type {
  WorkspaceVFS,
  WorkspaceVfsPathPolicy,
  WorkspaceVfsReadResult,
} from "../security/contracts.ts";

const DENIED_EXACT_SEGMENTS: Readonly<Record<string, true>> = {
  ".git": true,
  ".gitattributes": true,
  ".gitmodules": true,
  ".git-credentials": true,
  ".aws": true,
  ".kube": true,
};

const DENIED_DIRECTORY_SEGMENTS: Readonly<Record<string, true>> = {
  secrets: true,
  secret: true,
};

const DENIED_BASENAMES: Readonly<Record<string, true>> = {
  ".dockercfg": true,
  ".npmrc": true,
  ".netrc": true,
  ".pypirc": true,
  id_rsa: true,
  "id_rsa.pub": true,
  id_ed25519: true,
  "id_ed25519.pub": true,
  id_ecdsa: true,
  "id_ecdsa.pub": true,
  id_dsa: true,
  "id_dsa.pub": true,
};

const DENIED_EXTENSIONS = [
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".pem",
  ".key",
  ".ppk",
  ".der",
  ".pkcs8",
  ".pkcs12",
] as const;

function matchesExtraDeniedPattern(normalizedPath: string, pattern: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (normalizedPattern.length === 0) return false;
  const escaped = normalizedPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0GLOBSTAR\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("\0GLOBSTAR\0", ".*");
  return new RegExp(`^(?:.*/)?${escaped}(?:/.*)?$`, "i").test(normalizedPath);
}

export function normalizeWorkspaceRelativePath(rawPath: string): string {
  if (rawPath.includes("\0") || rawPath.includes("\n") || rawPath.includes("\r")) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Unsafe characters in workspace path: ${rawPath}`,
      context: { path: rawPath },
    });
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || isAbsolute(rawPath)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Path traversal attempt detected: ${rawPath}`,
      context: { path: rawPath },
    });
  }
  if (rawPath.replace(/\\/g, "/").split("/").includes("..")) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Path traversal attempt detected: ${rawPath}`,
      context: { path: rawPath },
    });
  }
  const segments = rawPath.split("/");
  const clean: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    clean.push(segment);
  }
  if (clean.length === 0) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Empty workspace path: ${rawPath}`,
      context: { path: rawPath },
    });
  }
  return clean.join("/");
}

export function isDeniedWorkspacePath(
  rawPath: string,
  extraDeniedPatterns?: readonly string[],
): boolean {
  const slashNormalized = rawPath.includes("\\") ? rawPath.replace(/\\/g, "/") : rawPath;
  const segments = slashNormalized
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) return false;

  const lowerSegments = segments.map((segment) => segment.toLowerCase());

  for (let i = 0; i < lowerSegments.length; i += 1) {
    const seg = lowerSegments[i] ?? "";
    if (Object.hasOwn(DENIED_EXACT_SEGMENTS, seg)) return true;
    if (seg.startsWith(".env")) return true;
    if (i < lowerSegments.length - 1 && Object.hasOwn(DENIED_DIRECTORY_SEGMENTS, seg)) {
      return true;
    }
    if (seg === ".docker" && lowerSegments[i + 1] === "config.json") return true;
  }

  const base = lowerSegments[lowerSegments.length - 1] ?? "";
  if (Object.hasOwn(DENIED_BASENAMES, base)) return true;
  if (base === "secrets" || base.startsWith("secret.") || base.startsWith("secrets.")) return true;
  for (const ext of DENIED_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }

  if (extraDeniedPatterns && extraDeniedPatterns.length > 0) {
    const normalized = segments.join("/");
    for (const pattern of extraDeniedPatterns) {
      if (matchesExtraDeniedPattern(normalized, pattern)) return true;
    }
  }

  return false;
}

export function assertWorkspacePathAllowed(
  rawPath: string,
  extraDeniedPatterns?: readonly string[],
): string {
  const normalized = normalizeWorkspaceRelativePath(rawPath);
  if (isDeniedWorkspacePath(normalized, extraDeniedPatterns)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "sensitive_path",
      message: `Blocked sensitive workspace path: ${normalized}`,
      context: { path: normalized },
    });
  }
  return normalized;
}

function assertUnderRoot(realRoot: string, candidate: string, requestedPath: string): void {
  if (candidate !== realRoot && !candidate.startsWith(realRoot + sep)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "symlink_escape",
      message: `Symlink escape blocked: ${requestedPath}`,
      context: { path: requestedPath },
    });
  }
}

export type CanonicalWorkspaceOpenResult = {
  readonly handle: FileHandle;
  readonly canonicalPath: string;
  readonly canonicalRelativePath: string;
  readonly stat: Stats;
};

export async function resolveCanonicalWorkspacePath(
  rootDir: string,
  relativePath: string,
  options?: {
    readonly allowSymlinks?: boolean;
    readonly deniedPathPatterns?: readonly string[];
    readonly enforcePolicy?: boolean;
  },
): Promise<{
  readonly canonicalPath: string;
  readonly canonicalRelativePath: string;
  readonly exists: boolean;
  readonly lstat: Stats | null;
}> {
  const normalized = normalizeWorkspaceRelativePath(relativePath);
  const enforcePolicy = options?.enforcePolicy ?? true;
  const realRoot = await realpath(rootDir);
  const candidate = resolve(realRoot, normalized);
  if (!candidate.startsWith(realRoot + sep)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Path traversal attempt detected: ${relativePath}`,
      context: { path: relativePath },
    });
  }

  const entry = await lstat(candidate).catch((error: unknown) => {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  });

  if (entry == null) {
    let ancestor = dirname(candidate);
    while (ancestor !== realRoot && ancestor.startsWith(realRoot + sep)) {
      const ancestorStat = await lstat(ancestor).catch((error: unknown) => {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        throw error;
      });
      if (ancestorStat != null) {
        if (ancestorStat.isSymbolicLink() && options?.allowSymlinks !== true) {
          throw new AppError({
            domain: "pr_workspace",
            kind: "symlink_escape",
            message: `Symlink escape blocked: ${relativePath}`,
            context: { path: relativePath },
          });
        }
        const realAncestor = await realpath(ancestor);
        assertUnderRoot(realRoot, realAncestor, relativePath);
        break;
      }
      ancestor = dirname(ancestor);
    }
    if (enforcePolicy && isDeniedWorkspacePath(normalized, options?.deniedPathPatterns)) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "sensitive_path",
        message: `Blocked sensitive workspace path: ${normalized}`,
        context: { path: normalized },
      });
    }
    return {
      canonicalPath: candidate,
      canonicalRelativePath: normalized,
      exists: false,
      lstat: null,
    };
  }

  if (entry.isSymbolicLink() && options?.allowSymlinks !== true) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "symlink_escape",
      message: `Symlink escape blocked: ${relativePath}`,
      context: { path: relativePath },
    });
  }

  const realCandidate = await realpath(candidate);
  assertUnderRoot(realRoot, realCandidate, relativePath);
  const canonicalRelativePath = relative(realRoot, realCandidate).split(sep).join("/");
  if (
    enforcePolicy &&
    (isDeniedWorkspacePath(normalized, options?.deniedPathPatterns) ||
      isDeniedWorkspacePath(canonicalRelativePath, options?.deniedPathPatterns))
  ) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "sensitive_path",
      message: `Blocked sensitive workspace path: ${canonicalRelativePath}`,
      context: { path: canonicalRelativePath },
    });
  }

  return {
    canonicalPath: realCandidate,
    canonicalRelativePath,
    exists: true,
    lstat: entry,
  };
}

export async function openCanonicalWorkspaceFile(params: {
  readonly rootDir: string;
  readonly relativePath: string;
  readonly allowSymlinks?: boolean;
  readonly deniedPathPatterns?: readonly string[];
  readonly enforcePolicy?: boolean;
  readonly signal?: AbortSignal;
}): Promise<CanonicalWorkspaceOpenResult | null> {
  throwIfAborted(params.signal, {
    message: `Workspace read aborted: ${params.relativePath}`,
    context: { path: params.relativePath },
  });

  const resolved = await resolveCanonicalWorkspacePath(params.rootDir, params.relativePath, {
    allowSymlinks: params.allowSymlinks,
    deniedPathPatterns: params.deniedPathPatterns,
    enforcePolicy: params.enforcePolicy,
  });
  if (!resolved.exists) return null;

  const realRoot = await realpath(params.rootDir);
  const openFlags = fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW;
  let handle: FileHandle;
  try {
    handle = await open(resolved.canonicalPath, openFlags);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP") {
      throw new AppError({
        domain: "pr_workspace",
        kind: "symlink_escape",
        message: `Symlink escape blocked: ${params.relativePath}`,
        context: { path: params.relativePath },
      });
    }
    throw error;
  }

  try {
    if (process.platform === "linux") {
      const fdPath = await readlink(`/proc/self/fd/${handle.fd}`);
      if (fdPath !== resolved.canonicalPath) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "symlink_escape",
          message: `Workspace path changed while opening: ${params.relativePath}`,
          context: { path: params.relativePath },
        });
      }
      assertUnderRoot(realRoot, fdPath, params.relativePath);
      const fdRel = relative(realRoot, fdPath).split(sep).join("/");
      if (
        (params.enforcePolicy ?? true) &&
        isDeniedWorkspacePath(fdRel, params.deniedPathPatterns)
      ) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "sensitive_path",
          message: `Blocked sensitive workspace path: ${fdRel}`,
          context: { path: fdRel },
        });
      }
    }

    const fileStat = await handle.stat();
    return {
      handle,
      canonicalPath: resolved.canonicalPath,
      canonicalRelativePath: resolved.canonicalRelativePath,
      stat: fileStat,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readFromPinnedHandle(
  handle: FileHandle,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ readonly buffer: Buffer; readonly truncated: boolean }> {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) {
    const probe = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(probe, 0, 1, 0);
    return { buffer: Buffer.alloc(0), truncated: bytesRead > 0 };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  const chunkSize = Math.min(64 * 1024, limit + 1);
  while (total <= limit) {
    throwIfAborted(signal, { message: "Workspace file read aborted" });
    const remaining = limit + 1 - total;
    const toRead = Math.min(chunkSize, remaining);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    if (total + bytesRead > limit) {
      const keep = limit - total;
      if (keep > 0) chunks.push(buf.subarray(0, keep));
      total = limit;
      truncated = true;
      break;
    }
    chunks.push(buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return { buffer: Buffer.concat(chunks, total), truncated };
}

export function createWorkspaceVfs(policy: WorkspaceVfsPathPolicy): WorkspaceVFS {
  const allowSymlinks = policy.allowSymlinks ?? false;

  const resolvePath = (relativePath: string): string => {
    const normalized = assertWorkspacePathAllowed(relativePath, policy.deniedPathPatterns);
    const realRoot = realpathSync(policy.rootDir);
    const candidate = resolve(realRoot, normalized);
    if (!candidate.startsWith(realRoot + sep)) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "path_traversal",
        message: `Path traversal attempt detected: ${relativePath}`,
        context: { path: relativePath },
      });
    }
    let entry: Stats | null = null;
    try {
      entry = lstatSync(candidate);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (entry === null) {
      let ancestor = dirname(candidate);
      while (ancestor !== realRoot && ancestor.startsWith(realRoot + sep)) {
        try {
          const ancestorStat = lstatSync(ancestor);
          if (ancestorStat.isSymbolicLink() && !allowSymlinks) {
            throw new AppError({
              domain: "pr_workspace",
              kind: "symlink_escape",
              message: `Symlink escape blocked: ${relativePath}`,
              context: { path: relativePath },
            });
          }
          assertUnderRoot(realRoot, realpathSync(ancestor), relativePath);
          break;
        } catch (error) {
          const code = errorCode(error);
          if (code === "ENOENT" || code === "ENOTDIR") {
            ancestor = dirname(ancestor);
            continue;
          }
          throw error;
        }
      }
      return candidate;
    }
    if (entry.isSymbolicLink() && !allowSymlinks) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "symlink_escape",
        message: `Symlink escape blocked: ${relativePath}`,
        context: { path: relativePath },
      });
    }
    const realCandidate = realpathSync(candidate);
    assertUnderRoot(realRoot, realCandidate, relativePath);
    const canonicalRel = relative(realRoot, realCandidate).split(sep).join("/");
    if (isDeniedWorkspacePath(canonicalRel, policy.deniedPathPatterns)) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "sensitive_path",
        message: `Blocked sensitive workspace path: ${canonicalRel}`,
        context: { path: canonicalRel },
      });
    }
    return realCandidate;
  };

  return {
    policy,
    resolvePath,
    async readFile(relativePath, options): Promise<WorkspaceVfsReadResult> {
      const opened = await openCanonicalWorkspaceFile({
        rootDir: policy.rootDir,
        relativePath,
        allowSymlinks,
        deniedPathPatterns: policy.deniedPathPatterns,
        signal: options?.signal,
      });
      if (opened === null) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "path_traversal",
          message: `Workspace file does not exist: ${relativePath}`,
          context: { path: relativePath, errorCode: "ENOENT" },
        });
      }
      try {
        if (!opened.stat.isFile()) {
          throw new AppError({
            domain: "pr_workspace",
            kind: "path_traversal",
            message: `Workspace path is not a regular file: ${opened.canonicalRelativePath}`,
            context: { path: opened.canonicalRelativePath },
          });
        }
        const effectiveMaxBytes =
          options?.maxBytes != null
            ? Math.min(options.maxBytes, policy.maxFileBytes)
            : policy.maxFileBytes;
        if (options?.maxBytes == null && opened.stat.size > policy.maxFileBytes) {
          throw new AppError({
            domain: "pr_workspace",
            kind: "fetch_too_large",
            message: `Workspace file exceeds ${policy.maxFileBytes} byte limit: ${opened.canonicalRelativePath}`,
            context: {
              path: opened.canonicalRelativePath,
              size: opened.stat.size,
              maxFileBytes: policy.maxFileBytes,
            },
          });
        }
        const { buffer, truncated } = await readFromPinnedHandle(
          opened.handle,
          effectiveMaxBytes,
          options?.signal,
        );
        return {
          path: opened.canonicalRelativePath,
          content: buffer.toString("utf8"),
          byteLength: buffer.length,
          truncated,
        };
      } finally {
        await opened.handle.close().catch(() => undefined);
      }
    },
    async stat(relativePath) {
      const resolved = await resolveCanonicalWorkspacePath(policy.rootDir, relativePath, {
        allowSymlinks,
        deniedPathPatterns: policy.deniedPathPatterns,
      });
      if (!resolved.exists || resolved.lstat === null) {
        return { exists: false, isFile: false, isDirectory: false, byteLength: 0 };
      }
      return {
        exists: true,
        isFile: resolved.lstat.isFile(),
        isDirectory: resolved.lstat.isDirectory(),
        byteLength: resolved.lstat.size,
      };
    },
  };
}
