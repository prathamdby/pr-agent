import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, rmdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import * as v from "valibot";
import { AppError } from "../../errors/appError.ts";
import { logDebug } from "../../evlog.ts";
import {
  neutralizeEvidenceDelimiters,
  neutralizeForgedTrustHeaders,
} from "../../prompts/shared.ts";
import {
  assertContainedWorkspacePath,
  assertWorkspacePath,
  supportsMultiQueryGrep,
  type CheckoutCoverage,
  type PathPolicy,
  type PinnedRepositoryReader,
  type RepositoryReader,
  type WorkspacePathDiff,
} from "../../prWorkspace/repositoryReader.ts";
import { parseCommentableRightLineRanges } from "../../prWorkspace/reviewDiffIndex.ts";
import {
  isDeniedWorkspacePath,
  resolveCanonicalWorkspacePath,
} from "../../prWorkspace/workspaceVfs.ts";
import type { OpenReviewThread } from "../../review/findingMarker.ts";
import { neutralizeMarkerEcho } from "../../review/findingMarker.ts";
import {
  hashNormalizedLineText,
  normalizeEvidencePath,
  recordDeliveredFileRead,
  type DeliveredFileRead,
  type EvidenceDescriptor,
  type EvidenceLedger,
} from "../../review/evidenceLedger.ts";
import {
  LOCAL_WORKSPACE_DIFF_RESPONSE_BYTES,
  LOCAL_WORKSPACE_MAX_FILE_BYTES,
  LOCAL_WORKSPACE_PATH_SUGGESTION_MIN_SIMILARITY,
  LOCAL_WORKSPACE_READ_MAX_PATH_SUGGESTIONS,
  LOCAL_WORKSPACE_READ_RESPONSE_BYTES,
  LOCAL_WORKSPACE_SEARCH_MAX_FILES,
  LOCAL_WORKSPACE_SEARCH_MAX_MATCHES,
  LOCAL_WORKSPACE_SEARCH_MAX_TERMS,
  LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES,
  LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS,
  MAX_TOOL_ROUNDS,
  SENSITIVE_PATH_PATTERNS,
} from "../../settings/index.ts";
import { isRecord } from "../../util/typeGuards.ts";
import {
  createAskPathGate,
  isSensitivePath,
  redactPorcelainBlame,
  sanitizeToolResultForAsk,
  type AskPathGate,
} from "../ask/askSafety.ts";
import type { AgentRunnerToolExecutor } from "../providers.ts";
import {
  capTextOutput,
  createPrivateSpillDir,
  disposeSpillFile,
  MISSING_FROM_CHECKOUT_REASON,
  type BudgetedWorkspaceTextFileRead,
  type SpilledWorkspaceTextFileRead,
  type TextSpillScope,
} from "./readWorkspaceTextFile.ts";
import {
  defineLocalTool,
  literalQueryParam,
  maxLinesParam,
  maxResultsParam,
  repoPathParam,
  startLineParam,
  toExecutor,
  toPiTool,
  type LocalTool,
} from "./toolHelpers.ts";

const CHANGED_FILE_PAGE_MAX_ITEMS = 100;
const CHANGED_FILE_PAGE_MAX_BYTES = 24_000;

export type ChangedFileRecord = {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: string;
  readonly presentInCheckout: boolean;
};

export type ChangedFilePage = {
  readonly files: readonly ChangedFileRecord[];
  readonly total: number;
  readonly truncated: boolean;
  readonly headSha: string;
  readonly continuation: string | null;
  readonly warning?: string;
};

export type ChangedFilePageFailure = "malformed" | "head_mismatch" | "offset" | "undeliverable";

export type ChangedFilePageResult =
  | { readonly ok: true; readonly page: ChangedFilePage }
  | { readonly ok: false; readonly reason: ChangedFilePageFailure };

function encodeContinuation(head: string, offset: number): string {
  return `cf1.${Buffer.from(JSON.stringify({ v: 1, head: head.toLowerCase(), offset }), "utf8").toString("base64url")}`;
}

function decodeContinuation(
  token: string,
): { readonly head: string; readonly offset: number } | null {
  if (!token.startsWith("cf1.")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token.slice(4), "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const keys = Object.keys(parsed);
  if (
    keys.length !== 3 ||
    parsed.v !== 1 ||
    !keys.every((k) => k === "v" || k === "head" || k === "offset")
  ) {
    return null;
  }
  if (
    typeof parsed.head !== "string" ||
    parsed.head.length === 0 ||
    typeof parsed.offset !== "number" ||
    !Number.isInteger(parsed.offset) ||
    parsed.offset < 0
  ) {
    return null;
  }
  return { head: parsed.head, offset: parsed.offset };
}

function pageFits(page: ChangedFilePage): boolean {
  return Buffer.byteLength(JSON.stringify(page), "utf8") <= CHANGED_FILE_PAGE_MAX_BYTES;
}

function payloadFor(
  input: {
    readonly files: readonly ChangedFileRecord[];
    readonly headSha: string;
    readonly truncated: boolean;
    readonly warning?: string;
  },
  start: number,
  count: number,
): ChangedFilePage {
  return {
    files: input.files.slice(start, start + count),
    total: input.files.length,
    truncated: input.truncated,
    headSha: input.headSha,
    continuation:
      start + count < input.files.length ? encodeContinuation(input.headSha, start + count) : null,
    ...(input.warning !== undefined ? { warning: input.warning } : {}),
  };
}

export function pageChangedFiles(input: {
  readonly files: readonly ChangedFileRecord[];
  readonly headSha: string;
  readonly truncated: boolean;
  readonly warning?: string;
  readonly continuation?: string;
}): ChangedFilePageResult {
  let start = 0;
  if (input.continuation !== undefined) {
    const token = decodeContinuation(input.continuation);
    if (!token) return { ok: false, reason: "malformed" };
    if (token.head !== input.headSha.toLowerCase()) return { ok: false, reason: "head_mismatch" };
    if (
      token.offset > input.files.length ||
      (token.offset === input.files.length && token.offset > 0)
    ) {
      return { ok: false, reason: "offset" };
    }
    start = token.offset;
  }
  if (start === input.files.length) return { ok: true, page: payloadFor(input, start, 0) };

  const limit = Math.min(CHANGED_FILE_PAGE_MAX_ITEMS, input.files.length - start);
  const fullCandidate = payloadFor(input, start, limit);
  if (pageFits(fullCandidate)) return { ok: true, page: fullCandidate };
  let low = 1;
  let high = limit - 1;
  let fitted: ChangedFilePage | null = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = payloadFor(input, start, mid);
    if (pageFits(candidate)) {
      fitted = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return fitted ? { ok: true, page: fitted } : { ok: false, reason: "undeliverable" };
}

const VERIFICATION_CONTROL_PATH_PATTERNS: readonly RegExp[] = [
  /^\.git(?:\/|$)/i,
  /^\.pr-agent(?:\/|$)/i,
  /(^|\/)\.github(\/|$)/i,
  /(^|\/)\.husky(\/|$)/i,
  /(^|\/)\.git\/hooks(\/|$)/i,
  /(^|\/)CODEOWNERS$/i,
  /(^|\/)\.pre-commit-config\.ya?ml$/i,
  /(^|\/)lefthook\.ya?ml$/i,
  /(^|\/)Dockerfile(?:\.[^/]+)?$/i,
  /(^|\/)docker-compose[^/]*\.ya?ml$/i,
  /(^|\/)compose[^/]*\.ya?ml$/i,
  /(^|\/)Chart\.ya?ml$/i,
  /(^|\/)values(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)helm(\/|$)/i,
  /(^|\/)k8s(\/|$)/i,
  /(^|\/)kubernetes(\/|$)/i,
  /(^|\/)deploy(\/|$)/i,
  /(^|\/)deployment[s]?(\/|$)/i,
  /(^|\/)\.terraform(\/|$)/i,
  /\.tf$/i,
  /(^|\/)vercel\.json$/i,
  /(^|\/)netlify\.toml$/i,
  /(^|\/)fly\.toml$/i,
  /(^|\/)Procfile$/i,
  /(^|\/)\.circleci(\/|$)/i,
  /(^|\/)\.gitlab-ci\.ya?ml$/i,
  /(^|\/)cloudbuild\.ya?ml$/i,
  /(^|\/)buildspec\.ya?ml$/i,
  /(^|\/)Jenkinsfile$/i,
  /(^|\/)\.buildkite(\/|$)/i,
  /(^|\/)azure-pipelines(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)\.travis\.ya?ml$/i,
  /(^|\/)bitbucket-pipelines\.ya?ml$/i,
  /(^|\/)appveyor\.ya?ml$/i,
  /(^|\/)\.drone\.ya?ml$/i,
  /(^|\/)Taskfile(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)Makefile$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)\.npmrc$/i,
  /\.jsonc$/i,
  /(^|\/)\.yarnrc(?:\.yml)?$/i,
  /(^|\/)\.pnpmfile\.cjs$/i,
  /(^|\/)pnpm-workspace\.ya?ml$/i,
  /(^|\/)\.pubignore$/i,
  /(^|\/)pubspec\.ya?ml$/i,
  /(^|\/)\.gitmodules$/i,
  /(^|\/)pyproject\.toml$/i,
  /(^|\/)setup\.(?:py|cfg)$/i,
  /(^|\/)poetry\.lock$/i,
  /(^|\/)uv\.lock$/i,
  /(^|\/)Cargo\.toml$/i,
  /(^|\/)Cargo\.lock$/i,
  /(^|\/)go\.(?:mod|work)$/i,
  /(^|\/)go\.sum$/i,
  /(^|\/)Gemfile$/i,
  /(^|\/)Gemfile\.lock$/i,
  /(^|\/)build\.gradle(?:\.kts)?$/i,
  /(^|\/)pom\.xml$/i,
  /(^|\/)CMakeLists\.txt$/i,
  /(^|\/)bunfig\.toml$/i,
  /(^|\/)deno\.jsonc?$/i,
  /(^|\/)deno\.lock$/i,
];

const COMBINED_VERIFICATION_CONTROL_PATH_RE = new RegExp(
  [...SENSITIVE_PATH_PATTERNS, ...VERIFICATION_CONTROL_PATH_PATTERNS]
    .map((p) => `(?:${p.source})`)
    .join("|"),
  "i",
);

function isVerificationControlPath(path: string): boolean {
  const slashNormalized = path.includes("\\") ? path.replace(/\\/g, "/") : path;
  const normalized = slashNormalized.startsWith("./")
    ? slashNormalized.replace(/^(?:\.\/)+/, "")
    : slashNormalized;
  return COMBINED_VERIFICATION_CONTROL_PATH_RE.test(normalized);
}

const VERIFICATION_SCOPED_CONTROL_PATH_PATTERNS: readonly RegExp[] = [
  /^\.github\/workflows\/[^/]+\.ya?ml$/i,
  /(^|\/)Dockerfile(?:\.[^/]+)?$/i,
];

function normalizeVerificationPath(path: string): string {
  return normalizeEvidencePath(path).replace(/^(?:\.\/)+/, "");
}

function clampMaxResults(requested: number, cap: number): number {
  if (!Number.isFinite(requested)) return cap;
  return Math.max(1, Math.min(Math.floor(requested), cap));
}

function isVerificationScopedControlPath(path: string): boolean {
  const normalized = normalizeVerificationPath(path);
  if (
    !normalized ||
    isDeniedWorkspacePath(normalized) ||
    isSensitivePath(normalized) ||
    /\.jsonc$/i.test(normalized)
  ) {
    return false;
  }
  return VERIFICATION_SCOPED_CONTROL_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

function collectVerificationAllowedControlPaths(
  candidates: Iterable<string | undefined>,
): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeVerificationPath(candidate);
    if (isVerificationScopedControlPath(normalized)) allowed.add(normalized);
  }
  return allowed;
}

function isMissingPathError(error: unknown): boolean {
  const code =
    error != null && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

async function isAllowedCanonicalSearchPath(
  root: string,
  realRoot: string,
  path: string,
  allows: (candidate: string) => boolean,
  normalize: (candidate: string) => string,
): Promise<boolean> {
  const normalized = normalize(path);
  if (!normalized || !allows(normalized)) return false;
  try {
    const fullPath = assertWorkspacePath(root, path);
    const entry = await lstat(fullPath);
    if (entry.isSymbolicLink()) return false;
    const realCandidate = await realpath(fullPath);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) return false;
    const realRel = normalize(relative(realRoot, realCandidate).split(sep).join("/"));
    return realRel === normalized && allows(realRel);
  } catch (error) {
    if (isMissingPathError(error) || error instanceof AppError) return false;
    throw error;
  }
}

async function resolveVerificationSearchPaths(
  root: string,
  all: readonly string[],
  policy: PathPolicy,
): Promise<{ readonly allowedPaths: readonly string[]; readonly filteredCount: number }> {
  if (all.length === 0) return { allowedPaths: [], filteredCount: 0 };
  const allowedMask = new Uint8Array(all.length);
  const byDir = new Map<
    string,
    Array<{ readonly index: number; readonly base: string; readonly path: string }>
  >();
  const fallbackItems: Array<{ readonly index: number; readonly path: string }> = [];
  for (const [index, entry] of all.entries()) {
    if (!policy.allows(entry)) continue;
    if (
      normalizeVerificationPath(entry) !== entry ||
      entry.startsWith("/") ||
      entry.split("/").includes("..")
    ) {
      fallbackItems.push({ index, path: entry });
      continue;
    }
    const slash = entry.lastIndexOf("/");
    const dir = slash === -1 ? "" : entry.slice(0, slash);
    const base = slash === -1 ? entry : entry.slice(slash + 1);
    let group = byDir.get(dir);
    if (group === undefined) {
      group = [];
      byDir.set(dir, group);
    }
    group.push({ index, base, path: entry });
  }
  if (byDir.size > 0) {
    const realRoot = await realpath(root);
    const dirEntries = [...byDir.entries()];
    for (let offset = 0; offset < dirEntries.length; offset += 64) {
      await Promise.all(
        dirEntries.slice(offset, offset + 64).map(async ([dir, items]) => {
          const dirFull = dir.length === 0 ? root : assertWorkspacePath(root, dir);
          const expectedRealDir = dir.length === 0 ? realRoot : join(realRoot, dir);
          let entries: Dirent[];
          try {
            if ((await realpath(dirFull)) !== expectedRealDir) return;
            entries = await readdir(dirFull, { withFileTypes: true });
          } catch (error) {
            if (isMissingPathError(error) || error instanceof AppError) return;
            throw error;
          }
          const direntByName = new Map(entries.map((dirent) => [dirent.name, dirent]));
          for (const item of items) {
            const dirent = direntByName.get(item.base);
            if (dirent === undefined || dirent.isSymbolicLink()) continue;
            if (dirent.isFile()) allowedMask[item.index] = 1;
            else fallbackItems.push({ index: item.index, path: item.path });
          }
        }),
      );
    }
  }
  for (let offset = 0; offset < fallbackItems.length; offset += 64) {
    const chunk = fallbackItems.slice(offset, offset + 64);
    const results = await Promise.all(chunk.map((item) => policy.allowsSearch(item.path)));
    chunk.forEach((item, i) => {
      if (results[i]) allowedMask[item.index] = 1;
    });
  }
  const allowedPaths = all.filter((_, i) => allowedMask[i] === 1);
  return { allowedPaths, filteredCount: all.length - allowedPaths.length };
}

export function createPathPolicy(
  root: string,
  profile:
    | { readonly kind: "investigation"; readonly gate: AskPathGate }
    | { readonly kind: "verification"; readonly allowedControlPaths?: ReadonlySet<string> },
): PathPolicy {
  let realRootPromise: Promise<string> | undefined;
  const resolveRealRoot = () => {
    realRootPromise ??= realpath(root).catch((error: unknown) => {
      realRootPromise = undefined;
      throw error;
    });
    return realRootPromise;
  };
  const allowedControlPaths =
    profile.kind === "verification"
      ? collectVerificationAllowedControlPaths(profile.allowedControlPaths ?? [])
      : undefined;
  const normalize = (path: string) => {
    if (profile.kind === "verification") return normalizeVerificationPath(path);
    return normalizeEvidencePath(path);
  };
  const allows = (path: string) => {
    const normalized = normalize(path);
    if (!normalized) return false;
    if (isDeniedWorkspacePath(normalized) || isSensitivePath(normalized)) return false;
    if (profile.kind === "investigation") return true;
    if (!isVerificationControlPath(normalized)) return true;
    return allowedControlPaths?.has(normalized) === true;
  };
  const sensitiveErrorDomain = profile.kind === "investigation" ? "ask" : "verification";
  const assertDiff = (path: string) => {
    const normalized = normalize(path);
    if (!allows(normalized)) {
      throw new AppError({
        domain: sensitiveErrorDomain,
        kind: "sensitive_path_blocked",
        message: `Blocked sensitive path "${normalized}"`,
        context: { path: normalized },
      });
    }
    assertWorkspacePath(root, normalized);
    return normalized;
  };
  return {
    allows,
    assertDiff,
    resolveRead: async (path) => {
      const normalized = assertDiff(path);
      const resolved = await resolveCanonicalWorkspacePath(root, normalized);
      if (!allows(resolved.canonicalRelativePath)) {
        throw new AppError({
          domain: sensitiveErrorDomain,
          kind: "sensitive_path_blocked",
          message: `Blocked sensitive path "${resolved.canonicalRelativePath}"`,
          context: { path: resolved.canonicalRelativePath },
        });
      }
      return resolved.canonicalPath;
    },
    allowsSearch: (path) =>
      resolveRealRoot().then((realRoot) =>
        isAllowedCanonicalSearchPath(root, realRoot, path, allows, normalize),
      ),
  };
}

export type LocalWorkspaceToolLimits = {
  readonly maxFileBytes: number;
  readonly readResponseBytes: number;
  readonly diffResponseBytes: number;
  readonly searchMaxFiles: number;
  readonly searchMaxTotalBytes: number;
};

const DEFAULT_LOCAL_WORKSPACE_TOOL_LIMITS: LocalWorkspaceToolLimits = {
  maxFileBytes: LOCAL_WORKSPACE_MAX_FILE_BYTES,
  readResponseBytes: LOCAL_WORKSPACE_READ_RESPONSE_BYTES,
  diffResponseBytes: LOCAL_WORKSPACE_DIFF_RESPONSE_BYTES,
  searchMaxFiles: LOCAL_WORKSPACE_SEARCH_MAX_FILES,
  searchMaxTotalBytes: LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES,
};

const REVIEW_THREAD_LIMIT = 5;
const REVIEW_THREAD_FIELD_MAX_BYTES = 8_000;
const REVIEW_THREAD_TITLE_CAP = 200;

export type ReviewThreadSource = () => readonly OpenReviewThread[];

type ReviewThreadFieldEntry = {
  readonly findingId: string;
  readonly severity: string;
  readonly lens: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly title?: string;
  readonly detail?: string;
};

function reviewThreadGap(
  window: { readonly start: number; readonly end: number },
  thread: OpenReviewThread,
): number {
  if (thread.startLine == null || thread.endLine == null) return Number.MAX_SAFE_INTEGER;
  const start = Math.min(thread.startLine, thread.endLine);
  const end = Math.max(thread.startLine, thread.endLine);
  if (window.end < start) return start - window.end;
  if (end < window.start) return window.start - end;
  return 0;
}

function annotationWindow(
  requested: { readonly startLine?: number; readonly maxLines?: number },
  result?: object,
): { start: number; end: number } {
  const startLine =
    result != null && "startLine" in result && typeof result.startLine === "number"
      ? result.startLine
      : undefined;
  const endLine =
    result != null && "endLine" in result && typeof result.endLine === "number"
      ? result.endLine
      : undefined;
  if (requested.startLine != null || requested.maxLines != null) {
    const start = requested.startLine ?? 1;
    const end =
      requested.maxLines != null
        ? start + requested.maxLines - 1
        : endLine != null && endLine > 0
          ? endLine
          : start;
    return { start, end: Math.max(start, end) };
  }
  if (startLine != null && startLine > 0 && endLine != null && endLine > 0) {
    return { start: startLine, end: endLine };
  }
  return { start: 1, end: Number.MAX_SAFE_INTEGER };
}

function diffAnnotationWindow(diff: string): { start: number; end: number } {
  const ranges = parseCommentableRightLineRanges(diff);
  if (ranges.length === 0) return { start: 1, end: Number.MAX_SAFE_INTEGER };
  return {
    start: Math.min(...ranges.map((r) => r[0])),
    end: Math.max(...ranges.map((r) => r[1])),
  };
}

function neutralizeToolText(text: string): string {
  return neutralizeForgedTrustHeaders(neutralizeEvidenceDelimiters(text));
}

function neutralizeThreadText(text: string): string {
  return neutralizeToolText(neutralizeMarkerEcho(text));
}

function fitReviewThreadField(entries: ReviewThreadFieldEntry[]): ReviewThreadFieldEntry[] {
  const fitted = [...entries];
  const over = () =>
    Buffer.byteLength(JSON.stringify(fitted), "utf8") > REVIEW_THREAD_FIELD_MAX_BYTES;
  for (let i = fitted.length - 1; i >= 0 && over(); i -= 1) {
    const entry = fitted[i];
    if (entry?.detail != null) {
      const { detail: _d, ...rest } = entry;
      fitted[i] = rest;
    }
  }
  while (fitted.length > 1 && over()) fitted.pop();
  const last = fitted[0];
  if (last != null && over()) {
    const { detail: _d, title: _t, ...rest } = last;
    fitted[0] = rest;
  }
  return fitted;
}

function reviewThreadField(
  threads: readonly OpenReviewThread[],
  path: string,
  window: { readonly start: number; readonly end: number },
  seen: Set<string>,
): readonly ReviewThreadFieldEntry[] | undefined {
  const matches = threads.filter((t) => t.path === path || t.previousPath === path);
  if (matches.length === 0) return undefined;
  const ranked = matches.toSorted(
    (l, r) =>
      reviewThreadGap(window, l) - reviewThreadGap(window, r) ||
      (l.startLine ?? Number.MAX_SAFE_INTEGER) - (r.startLine ?? Number.MAX_SAFE_INTEGER) ||
      l.findingId.localeCompare(r.findingId),
  );
  const includeDetail = !seen.has(path);
  const entries = ranked.slice(0, REVIEW_THREAD_LIMIT).map((thread): ReviewThreadFieldEntry => {
    const titleRaw = neutralizeThreadText(thread.title).replace(/\s+/g, " ").trim();
    const title =
      titleRaw.length <= REVIEW_THREAD_TITLE_CAP
        ? titleRaw
        : `${titleRaw.slice(0, REVIEW_THREAD_TITLE_CAP - 1)}…`;
    const detail = thread.detail == null ? undefined : neutralizeThreadText(thread.detail).trim();
    return {
      findingId: thread.findingId,
      severity: thread.severity,
      lens: thread.lens,
      startLine: thread.startLine,
      endLine: thread.endLine,
      ...(includeDetail ? { title, ...(detail ? { detail } : {}) } : {}),
    };
  });
  const fitted = fitReviewThreadField(entries);
  if (fitted.length === 0) return undefined;
  if (includeDetail) seen.add(path);
  return fitted;
}

export type GovernedReadWindow = Pick<
  EvidenceDescriptor,
  "path" | "startLine" | "endLine" | "headSha"
> & { readonly allowLineWindowTruncation?: boolean };

function primePathGate(
  workspace: PinnedRepositoryReader,
  pathGate: AskPathGate,
  extraAllowedPaths?: readonly string[],
) {
  pathGate.addPaths(workspace.changedFiles.map((file) => file.path));
  if (extraAllowedPaths?.length) pathGate.addPaths(extraAllowedPaths);
}

export function createGovernedReviewEvidenceReader(
  workspace: PinnedRepositoryReader,
  headSha: string,
) {
  const gate = createAskPathGate();
  primePathGate(workspace, gate);
  const policy = createPathPolicy(workspace.agentCwd, { kind: "investigation", gate });
  let remainingReads = MAX_TOOL_ROUNDS;
  let remainingBytes = LOCAL_WORKSPACE_READ_RESPONSE_BYTES * MAX_TOOL_ROUNDS;
  return async (readWindow: GovernedReadWindow): Promise<DeliveredFileRead | null> => {
    if (
      remainingReads <= 0 ||
      remainingBytes <= 0 ||
      readWindow.headSha !== headSha ||
      !policy.allows(readWindow.path) ||
      !workspace.isPathInCheckout(readWindow.path)
    ) {
      return null;
    }
    remainingReads -= 1;
    try {
      await assertContainedWorkspacePath(workspace.agentCwd, readWindow.path);
      const result = await workspace.readFile(readWindow.path, policy, {
        maxFileBytes: LOCAL_WORKSPACE_MAX_FILE_BYTES,
        maxResponseBytes: Math.min(LOCAL_WORKSPACE_READ_RESPONSE_BYTES, remainingBytes),
        window: {
          startLine: readWindow.startLine,
          maxLines: readWindow.endLine - readWindow.startLine + 1,
        },
      });
      if (result.refused || "spilled" in result) return null;
      const truncatedBeyondWindow =
        result.truncated &&
        !(
          readWindow.allowLineWindowTruncation === true &&
          result.truncationReason === "line window limit exceeded"
        );
      if (truncatedBeyondWindow) return null;
      remainingBytes -= Buffer.byteLength(result.content, "utf8");
      const lineCount =
        result.content.length === 0 ? 0 : result.content.replace(/\r\n/g, "\n").split("\n").length;
      return {
        path: readWindow.path,
        headSha,
        tool: "readWorkspaceFile",
        content: result.content,
        startLine: result.startLine,
        endLine: lineCount === 0 ? result.endLine : result.startLine + lineCount - 1,
        clampedLines: result.clampedLines,
      };
    } catch (error) {
      if (
        error instanceof AppError &&
        (error.code === "pr_workspace.symlink_escape" ||
          error.code === "pr_workspace.path_traversal")
      ) {
        return null;
      }
      throw error;
    }
  };
}

function coverageWarning(coverage: CheckoutCoverage): string | undefined {
  const parts: string[] = [];
  if (coverage.mode === "sparse")
    parts.push("sparse checkout — search and reads only see paths on disk");
  if (coverage.changeSetTruncated) parts.push("change set truncated");
  if (coverage.searchTruncated) parts.push("search truncated");
  if (coverage.warning) parts.push(coverage.warning);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function sameDirEntries(normalized: string, checkoutPaths: readonly string[]) {
  const slash = normalized.lastIndexOf("/");
  const dir = slash === -1 ? "" : normalized.slice(0, slash + 1);
  const filename = slash === -1 ? normalized : normalized.slice(slash + 1);
  const entries = checkoutPaths.filter((entry) => {
    if (!entry.startsWith(dir)) return false;
    const rest = entry.slice(dir.length);
    return rest.length > 0 && !rest.includes("/");
  });
  return { filename, entries };
}

function canonicalizeFilename(name: string): string {
  return name
    .normalize("NFC")
    .replace(/[\u202f\u00a0]/g, " ")
    .replace(/[\u2019\u2018]/g, "'");
}

function findUnicodeEquivalentPath(normalized: string, checkoutPaths: readonly string[]) {
  const { filename, entries } = sameDirEntries(normalized, checkoutPaths);
  if (!filename) return undefined;
  const target = canonicalizeFilename(filename);
  const matches = entries.filter(
    (entry) =>
      entry !== normalized &&
      canonicalizeFilename(entry.slice(entry.lastIndexOf("/") + 1)) === target,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function bigramDiceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const count = bigrams.get(bg) ?? 0;
    if (count > 0) {
      common += 1;
      bigrams.set(bg, count - 1);
    }
  }
  return (2 * common) / (a.length - 1 + (b.length - 1));
}

function suggestSimilarPaths(
  normalized: string,
  checkoutPaths: readonly string[],
  policy: PathPolicy,
): string[] {
  const { filename, entries } = sameDirEntries(normalized, checkoutPaths);
  const target = filename.toLowerCase();
  if (!target) return [];
  return entries
    .filter((entry) => entry !== normalized && policy.allows(entry))
    .map((entry) => ({
      path: entry,
      score: bigramDiceSimilarity(target, entry.slice(entry.lastIndexOf("/") + 1).toLowerCase()),
    }))
    .filter((e) => e.score >= LOCAL_WORKSPACE_PATH_SUGGESTION_MIN_SIMILARITY)
    .toSorted((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, LOCAL_WORKSPACE_READ_MAX_PATH_SUGGESTIONS)
    .map((e) => e.path);
}

function diffEvidenceFields(evidence: WorkspacePathDiff, diff: string) {
  return {
    diff,
    availability: evidence.availability,
    reason: evidence.reason,
    ...(evidence.reason === "rename_previous_path" ? { currentPath: evidence.currentPath } : {}),
  };
}

async function searchRankedTerms(
  workspace: PinnedRepositoryReader,
  params: {
    readonly terms: readonly string[];
    readonly maxResults: number;
    readonly maxOutputBytes: number;
    readonly allowedPaths: readonly string[];
  },
  view: {
    readonly recordSearchTruncated: () => void;
    readonly checkoutCoverage: () => CheckoutCoverage;
  },
) {
  const fullCoverage = params.allowedPaths.length === workspace.sortedCheckoutPaths.length;
  const perTermMaxOutputBytes = Math.floor(params.maxOutputBytes / params.terms.length);
  const pathArg = fullCoverage ? {} : { paths: params.allowedPaths };
  let results:
    | ReadonlyArray<{
        readonly term: string;
        readonly result: Awaited<ReturnType<PinnedRepositoryReader["grepLiteral"]>>;
      }>
    | undefined;
  const firstTerm = params.terms[0];
  if (
    params.terms.length > 1 &&
    firstTerm !== undefined &&
    supportsMultiQueryGrep(workspace.grepLiteral) &&
    params.terms.every((term) => !term.includes("\n") && !term.includes("\r"))
  ) {
    const combined = await workspace.grepLiteral({
      query: firstTerm,
      queries: params.terms,
      maxResults: LOCAL_WORKSPACE_SEARCH_MAX_MATCHES,
      maxOutputBytes: perTermMaxOutputBytes,
      ...pathArg,
    });
    if (!combined.truncated && combined.matches.length <= LOCAL_WORKSPACE_SEARCH_MAX_MATCHES) {
      results = params.terms.map((term) => ({
        term,
        result: {
          matches: combined.matches.filter((match) => match.text.includes(term)),
          truncated: false,
        },
      }));
    }
  }
  results ??= await Promise.all(
    params.terms.map(async (term) => ({
      term,
      result: await workspace.grepLiteral({
        query: term,
        maxResults: LOCAL_WORKSPACE_SEARCH_MAX_MATCHES,
        maxOutputBytes: perTermMaxOutputBytes,
        ...pathArg,
      }),
    })),
  );
  const byPath = new Map<
    string,
    { readonly terms: Set<string>; readonly lines: Map<number, string> }
  >();
  for (const { term, result } of results) {
    for (const match of result.matches.slice(0, LOCAL_WORKSPACE_SEARCH_MAX_MATCHES)) {
      let file = byPath.get(match.path);
      if (file == null) {
        file = { terms: new Set(), lines: new Map() };
        byPath.set(match.path, file);
      }
      file.terms.add(term);
      file.lines.set(match.line, match.text);
    }
  }
  const ranked = [...byPath.entries()].toSorted(
    ([pathA, a], [pathB, b]) =>
      b.terms.size - a.terms.size || b.lines.size - a.lines.size || pathA.localeCompare(pathB),
  );
  const matches: { path: string; line: number; text: string }[] = [];
  for (const [path, file] of ranked) {
    for (const [line, text] of [...file.lines.entries()].toSorted(([a], [b]) => a - b)) {
      matches.push({ path, line, text });
    }
  }
  const truncated =
    results.some(
      ({ result }) =>
        result.truncated || result.matches.length > LOCAL_WORKSPACE_SEARCH_MAX_MATCHES,
    ) || matches.length > params.maxResults;
  if (truncated) view.recordSearchTruncated();
  const coverage = view.checkoutCoverage();
  const warning = truncated ? coverageWarning(coverage) : undefined;
  return {
    files: ranked.slice(0, params.maxResults).map(([path, file]) => ({
      path,
      terms: params.terms.filter((term) => file.terms.has(term)),
    })),
    matches: matches
      .slice(0, params.maxResults)
      .map((m) => ({ ...m, text: neutralizeToolText(m.text) })),
    truncated,
    pathsSearched: params.allowedPaths.length,
    filesScanned: byPath.size,
    ...(truncated ? { coverage, ...(warning ? { warning } : {}) } : {}),
  };
}

function buildInvestigationTools(
  workspace: PinnedRepositoryReader,
  opts?: {
    readonly limits?: LocalWorkspaceToolLimits;
    readonly pathGate?: AskPathGate;
    readonly extraAllowedPaths?: readonly string[];
    readonly evidenceLedger?: EvidenceLedger;
    readonly headSha?: string;
    readonly spillScope?: TextSpillScope;
    readonly reviewThreads?: ReviewThreadSource;
  },
) {
  const limits = opts?.limits ?? DEFAULT_LOCAL_WORKSPACE_TOOL_LIMITS;
  const pathGate = opts?.pathGate ?? createAskPathGate();
  const evidenceLedger = opts?.evidenceLedger;
  const headSha = opts?.headSha ?? evidenceLedger?.headSha;
  const seenReviewThreadPaths = new Set<string>();
  let searchTruncated = false;
  const checkoutCoverage = (): CheckoutCoverage => {
    const coverage = workspace.getCoverage();
    return searchTruncated ? { ...coverage, searchTruncated: true } : coverage;
  };
  const spillPaths: string[] = [];
  let jobSpillDirPromise: Promise<string> | undefined;
  const resolveSpillScope = async (): Promise<TextSpillScope | undefined> => {
    if (opts?.spillScope == null) return undefined;
    if (opts.spillScope.spillDir != null) return opts.spillScope;
    jobSpillDirPromise ??= createPrivateSpillDir();
    const spillDir = await jobSpillDirPromise;
    return { ...opts.spillScope, spillDir };
  };
  const withReviewThreads = <T extends Record<string, unknown>>(
    payload: T,
    path: string,
    window: { readonly start: number; readonly end: number },
  ) => {
    if (opts?.reviewThreads == null) return payload;
    const reviewThreads = reviewThreadField(
      opts.reviewThreads(),
      path,
      window,
      seenReviewThreadPaths,
    );
    return reviewThreads == null ? payload : { ...payload, reviewThreads };
  };
  const policy = createPathPolicy(workspace.agentCwd, { kind: "investigation", gate: pathGate });
  primePathGate(workspace, pathGate, opts?.extraAllowedPaths);
  const staticPathGate = opts?.pathGate == null;
  let cachedAllowed:
    | { readonly allowedPaths: readonly string[]; readonly fullCoverage: boolean }
    | undefined;
  const getAllowedPaths = () => {
    if (staticPathGate && cachedAllowed !== undefined) return cachedAllowed;
    const allowedPaths = workspace.sortedCheckoutPaths.filter((path) => policy.allows(path));
    const entry = {
      allowedPaths,
      fullCoverage: allowedPaths.length === workspace.sortedCheckoutPaths.length,
    };
    if (staticPathGate) cachedAllowed = entry;
    return entry;
  };

  const listChangedFiles = defineLocalTool({
    description:
      "List the files this pull request changes. Each entry has its path, the previous path when the file was renamed, its status, and whether the file exists in the PR head checkout. The other tools take paths from this list. Omit continuation to read the first page. Pass the returned continuation until it is null. files stays an array on every page. total is the number of files admitted for this head. truncated true means the pull request changes more files than this list admits, separate from another page of admitted files.",
    schema: v.object({
      continuation: v.optional(
        v.pipe(
          v.string(),
          v.description("Token from the previous page. Omit it to read the first page."),
        ),
      ),
    }),
    run: async ({ continuation: rawContinuation }) => {
      const continuation = rawContinuation?.trim() ? rawContinuation : undefined;
      const listedHead = workspace.headSha;
      const reviewedHead = opts?.headSha;
      if (
        reviewedHead !== undefined &&
        listedHead.length > 0 &&
        reviewedHead.toLowerCase() !== listedHead.toLowerCase()
      ) {
        throw new AppError({
          domain: "tool",
          kind: "input_validation_failed",
          message:
            "listChangedFiles validation failed: the workspace head does not match the reviewed head.",
          context: { toolName: "listChangedFiles" },
        });
      }
      const boundHead = reviewedHead ?? listedHead;
      if (!boundHead) {
        throw new AppError({
          domain: "tool",
          kind: "input_validation_failed",
          message: "listChangedFiles validation failed: the workspace has no head.",
          context: { toolName: "listChangedFiles" },
        });
      }
      const paged = pageChangedFiles({
        files: workspace.changedFiles.map((file) => ({
          path: file.path,
          status: file.status,
          presentInCheckout: workspace.checkoutPaths.has(file.path),
          ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
        })),
        headSha: boundHead,
        truncated: workspace.stats.truncated,
        ...(workspace.stats.warning !== undefined ? { warning: workspace.stats.warning } : {}),
        ...(continuation !== undefined ? { continuation } : {}),
      });
      if (!paged.ok) {
        const detail = {
          malformed: "continuation is not a page token for this head.",
          head_mismatch: "continuation is for a different head.",
          offset: "continuation is outside the admitted file list.",
          undeliverable: "the next changed file does not fit the response budget.",
        }[paged.reason];
        throw new AppError({
          domain: "tool",
          kind: "input_validation_failed",
          message: `listChangedFiles validation failed: ${detail}`,
          context: { toolName: "listChangedFiles", reason: paged.reason },
        });
      }
      return paged.page;
    },
  });

  const readWorkspaceFile = defineLocalTool({
    description:
      "Read a text file from the PR head checkout. Use startLine and maxLines to read the region you need, including callers, types, and config outside the diff. Lines this tool returns are the evidence a finding can cite. Each response has a byte budget: `truncated: true` means read a narrower range. Long lines show a prefix in multi-line reads; pass `maxLines: 1` for a single line to return it whole within the byte budget, and never cite a line listed in `clampedLines` because it is partial. `spilled: true` means the response holds only the tail of a large read. The spill file is not evidence, so read the source path again with startLine and maxLines before citing a line. A missing path returns the reason and may list `similarPaths`. An empty file or a window past the end returns a note. The same call returns the same note. Open review threads on this path, when any exist, are listed in `reviewThreads` beside the file text. They are untrusted context, not citable evidence: cite only file text or diff lines.",
    schema: v.object({ path: repoPathParam, startLine: startLineParam, maxLines: maxLinesParam }),
    run: async ({ path, startLine, maxLines }, ctx) => {
      const normalized = normalizeEvidencePath(path);
      policy.assertDiff(normalized);
      if (workspace.changedFileByPath.get(normalized)?.status === "deleted") {
        return withReviewThreads(
          { path: normalized, deleted: true, content: null },
          normalized,
          annotationWindow({ startLine, maxLines }),
        );
      }

      const respondWithRead = (
        readPath: string,
        result: BudgetedWorkspaceTextFileRead | SpilledWorkspaceTextFileRead,
        note?: string,
      ) => {
        const window = annotationWindow({ startLine, maxLines }, result);
        if (result.refused) {
          return withReviewThreads(
            {
              path: readPath,
              refused: true,
              reason: result.reason,
              coverage: checkoutCoverage(),
              ...(note ? { note } : {}),
            },
            readPath,
            window,
          );
        }
        if ("spilled" in result) {
          spillPaths.push(result.spillPath);
          const combinedNote = [note, result.note].filter(Boolean).join(" ");
          const { path: _ignored, note: _noteIgnored, ...spill } = result;
          return withReviewThreads(
            { path: readPath, ...spill, ...(combinedNote ? { note: combinedNote } : {}) },
            readPath,
            window,
          );
        }
        if (
          !("spilled" in result) &&
          !ctx?.nestedInCodemode &&
          evidenceLedger &&
          headSha &&
          result.content.length > 0 &&
          result.startLine > 0 &&
          result.endLine > 0
        ) {
          recordDeliveredFileRead(evidenceLedger, {
            path: readPath,
            headSha,
            tool: "readWorkspaceFile",
            startLine: result.startLine,
            endLine: result.endLine,
            content: result.content,
            clampedLines: result.clampedLines,
          });
        }
        const combinedNote = [note, result.note].filter(Boolean).join(" ");
        return withReviewThreads(
          {
            path: readPath,
            ...result,
            content: neutralizeToolText(result.content),
            ...(combinedNote ? { note: combinedNote } : {}),
          },
          readPath,
          window,
        );
      };

      const spillScope = await resolveSpillScope();
      const readOpts = {
        maxFileBytes: limits.maxFileBytes,
        maxResponseBytes: limits.readResponseBytes,
        window: { startLine, maxLines },
        ...(spillScope != null ? { spillScope } : {}),
      };

      const respondToMissing = async () => {
        const resolved = findUnicodeEquivalentPath(normalized, workspace.sortedCheckoutPaths);
        if (resolved !== undefined && policy.allows(resolved)) {
          return respondWithRead(
            resolved,
            await workspace.readFile(resolved, policy, readOpts),
            `requested '${normalized}' not found byte-for-byte; resolved to unicode-equivalent '${resolved}'`,
          );
        }
        const similarPaths = suggestSimilarPaths(normalized, workspace.sortedCheckoutPaths, policy);
        return withReviewThreads(
          {
            path: normalized,
            refused: true,
            reason: MISSING_FROM_CHECKOUT_REASON,
            coverage: checkoutCoverage(),
            ...(similarPaths.length > 0 ? { similarPaths } : {}),
          },
          normalized,
          annotationWindow({ startLine, maxLines }),
        );
      };

      if (!workspace.isPathInCheckout(normalized)) return respondToMissing();
      const result = await workspace.readFile(normalized, policy, readOpts);
      if (result.refused && result.refusalKind === "missing") return respondToMissing();
      return respondWithRead(normalized, result);
    },
  });

  const searchWorkspace = defineLocalTool({
    description:
      "Search every readable file in the PR head checkout for literal text, matched case-sensitively. Use it to find callers, definitions, and config outside the diff. The search skips binary files. Pass `terms` with related literals, for example a function name, its error code, and its config key. This ranks files by how many of `query` and `terms` they contain. The response lists those files in `files`, best first, and `matches` follows that order. `truncated: true` means more matches exist than the response returned, so search for more specific text. `pathsSearched` counts the checkout paths scanned; `filesScanned` counts the files that matched.",
    schema: v.object({
      query: literalQueryParam,
      terms: v.optional(
        v.pipe(
          v.array(literalQueryParam),
          v.maxLength(LOCAL_WORKSPACE_SEARCH_MAX_TERMS),
          v.description(
            "More exact texts to rank files by, alongside query. Each is matched literally.",
          ),
        ),
      ),
      maxResults: v.optional(maxResultsParam, 20),
    }),
    run: async ({ query, terms, maxResults: requestedMaxResults }) => {
      const maxResults = clampMaxResults(requestedMaxResults, LOCAL_WORKSPACE_SEARCH_MAX_MATCHES);
      const { allowedPaths, fullCoverage } = getAllowedPaths();
      if (allowedPaths.length === 0) {
        return { matches: [], truncated: false, pathsSearched: 0, filesScanned: 0 };
      }
      if (terms?.length) {
        return searchRankedTerms(
          workspace,
          {
            terms: [...new Set([query, ...terms])],
            maxResults,
            maxOutputBytes: limits.searchMaxTotalBytes,
            allowedPaths,
          },
          {
            recordSearchTruncated: () => {
              searchTruncated = true;
            },
            checkoutCoverage,
          },
        );
      }
      const result = await workspace.grepLiteral({
        query,
        maxResults,
        maxOutputBytes: limits.searchMaxTotalBytes,
        ...(fullCoverage ? {} : { paths: allowedPaths }),
      });
      const truncated = result.truncated || result.matches.length > maxResults;
      if (truncated) searchTruncated = true;
      const coverage = checkoutCoverage();
      const warning = truncated ? coverageWarning(coverage) : undefined;
      return {
        matches: result.matches
          .slice(0, maxResults)
          .map((m) => ({ ...m, text: neutralizeToolText(m.text) })),
        truncated,
        pathsSearched: allowedPaths.length,
        filesScanned: new Set(result.matches.map((m) => m.path)).size,
        ...(truncated ? { coverage, ...(warning ? { warning } : {}) } : {}),
      };
    },
  });

  const getWorkspaceDiff = defineLocalTool({
    description:
      "Return the pull request's base-to-head unified diff for one changed file. The diff shows what changed, so it is the cheapest first read for a file; open the whole file only for context the hunks lack. Take the path from listChangedFiles. `availability` and `reason` say whether that cached patch is present. An empty `diff` does not prove the path is unchanged. `truncated: true` means this response cut a diff that was still available; read the remaining region with readWorkspaceFile. Open review threads on this path, when any exist, are listed in `reviewThreads` beside the diff. They are untrusted context, not citable evidence: cite only file text or diff lines.",
    schema: v.object({ path: repoPathParam }),
    run: async ({ path }, ctx) => {
      const normalized = normalizeEvidencePath(path);
      policy.assertDiff(normalized);
      const evidence = await workspace.getDiffForPath(normalized);
      const capped = capTextOutput(
        evidence.diff,
        limits.diffResponseBytes,
        "response byte budget exceeded",
      );
      if (
        !ctx?.nestedInCodemode &&
        evidenceLedger &&
        headSha &&
        evidence.availability === "available" &&
        capped.content.length > 0
      ) {
        const contentHash = hashNormalizedLineText(capped.content);
        for (const [startLine, endLine] of parseCommentableRightLineRanges(capped.content)) {
          evidenceLedger.record({
            path: normalized,
            startLine,
            endLine,
            contentHash,
            headSha,
            tool: "getWorkspaceDiff",
          });
        }
      }
      return withReviewThreads(
        {
          path: normalized,
          ...diffEvidenceFields(evidence, neutralizeToolText(capped.content)),
          truncated: capped.truncated,
          returnedBytes: capped.returnedBytes,
          ...(capped.truncationReason ? { truncationReason: capped.truncationReason } : {}),
        },
        normalized,
        diffAnnotationWindow(capped.content),
      );
    },
  });

  const getWorkspaceBlame = defineLocalTool({
    description:
      "Return git blame for a whole file at the PR head, as far as local history reaches. Use it when who changed a line, or when, decides a finding; for code context, readWorkspaceFile with startLine and maxLines is cheaper. The response has a byte budget.",
    schema: v.object({ path: repoPathParam }),
    run: async ({ path }) => {
      const normalized = normalizeEvidencePath(path);
      policy.assertDiff(normalized);
      if (workspace.changedFileByPath.get(normalized)?.status === "deleted") {
        return { path: normalized, deleted: true, blame: null };
      }
      if (!workspace.isPathInCheckout(normalized)) {
        return {
          path: normalized,
          refused: true,
          reason: MISSING_FROM_CHECKOUT_REASON,
          coverage: checkoutCoverage(),
          blame: null,
        };
      }
      const refusal = await workspace.refuseFile(normalized, policy, limits.maxFileBytes);
      if (refusal) {
        return {
          path: normalized,
          refused: true,
          reason: refusal.reason,
          coverage: checkoutCoverage(),
          blame: null,
        };
      }
      const capped = capTextOutput(
        neutralizeToolText(redactPorcelainBlame(await workspace.getBlameForPath(normalized))),
        limits.diffResponseBytes,
        "response byte budget exceeded",
      );
      return sanitizeToolResultForAsk("getWorkspaceBlame", {
        path: normalized,
        blame: capped.content,
        truncated: capped.truncated,
        returnedBytes: capped.returnedBytes,
        ...(capped.truncationReason ? { truncationReason: capped.truncationReason } : {}),
      });
    },
  });

  const resolveSymbol = defineLocalTool({
    description:
      "Find where a symbol is defined, using a heuristic index built for this run over TypeScript, JavaScript, and Python. Matches are navigation hints, not evidence: read the matching lines with readWorkspaceFile before citing a path or line.",
    schema: v.object({
      name: v.pipe(
        v.string(),
        v.minLength(1),
        v.description("Symbol name as written in code, for example `parseConfig`."),
      ),
      maxResults: v.optional(maxResultsParam, LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS),
    }),
    run: async ({ name, maxResults: requestedMaxResults }) => {
      const maxResults = clampMaxResults(
        requestedMaxResults,
        LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS,
      );
      await workspace.whenSymbolIndexReady?.();
      const status = workspace.getSymbolIndexStatus();
      const candidates = workspace.lookupSymbol(name, Number.MAX_SAFE_INTEGER);
      const allowedMatches: Array<(typeof candidates)[number]> = [];
      for (const candidate of candidates) {
        if (allowedMatches.length >= maxResults) break;
        if (await policy.allowsSearch(candidate.path)) {
          allowedMatches.push(candidate);
        }
      }
      return {
        name,
        available: status.available,
        matches: allowedMatches,
        ...(status.available ? {} : { reason: "Symbol index unavailable for this workspace." }),
        reminder: "Call readWorkspaceFile before citing any match.",
      };
    },
  });

  const findFiles = defineLocalTool({
    description:
      "Find files in the PR head checkout by path. Matching is fuzzy and case-insensitive, so part of a file name or directory, such as `prActorLease` or `migrations`, is enough. Returns paths only, best match first. Read a path with readWorkspaceFile before citing it. `truncated: true` means more paths matched.",
    schema: v.object({
      query: v.pipe(
        v.string(),
        v.minLength(1),
        v.description("Part of a file name or path, for example `prActorLease`."),
      ),
      maxResults: v.optional(maxResultsParam, 20),
    }),
    run: async ({ query, maxResults: requestedMaxResults }) => {
      const maxResults = clampMaxResults(requestedMaxResults, limits.searchMaxFiles);
      const { allowedPaths, fullCoverage } = getAllowedPaths();
      return workspace.findFiles({
        query,
        maxResults,
        ...(fullCoverage ? {} : { paths: allowedPaths }),
      });
    },
  });

  return {
    ...defineToolset({
      listChangedFiles,
      readWorkspaceFile,
      searchWorkspace,
      findFiles,
      getWorkspaceDiff,
      getWorkspaceBlame,
      resolveSymbol,
    }),
    checkoutCoverage,
    disposeSpillFiles: async () => {
      const paths = spillPaths.splice(0, spillPaths.length);
      const outcomes = await Promise.allSettled(paths.map((p) => disposeSpillFile(p)));
      if (jobSpillDirPromise !== undefined) {
        const spillDir = await jobSpillDirPromise.catch(() => null);
        if (spillDir !== null) {
          const removed = await rmdir(spillDir).then(
            () => true,
            () => false,
          );
          if (removed) jobSpillDirPromise = undefined;
        } else {
          jobSpillDirPromise = undefined;
        }
      }
      return paths.filter((_, i) => outcomes[i]?.status === "rejected");
    },
  };
}

const workspaceExecutionModes = new Map<string, "sequential">();

export function workspaceToolExecutionMode(name: string): "sequential" | undefined {
  return workspaceExecutionModes.get(name);
}

export function defineToolset<K extends string>(
  tools: Record<K, LocalTool>,
  mode?: "sequential",
): { readonly piTools: PiTool[]; readonly executors: Record<K, AgentRunnerToolExecutor> } {
  if (mode) for (const name of Object.keys(tools)) workspaceExecutionModes.set(name, mode);
  const entries = Object.entries(tools) as [K, LocalTool][];
  return {
    piTools: entries.map(([name, tool]) => toPiTool(name, tool)),
    executors: Object.fromEntries(
      entries.map(([name, tool]) => [name, toExecutor(name, tool)]),
    ) as Record<K, AgentRunnerToolExecutor>,
  };
}

function buildSimpleReadAndDiffTools(
  workspace: RepositoryReader,
  policy: PathPolicy,
  descriptions: { readonly read: string; readonly diff: string },
  neutralizeOutput = false,
) {
  const readWorkspaceFile = defineLocalTool({
    description: descriptions.read,
    schema: v.object({ path: repoPathParam, startLine: startLineParam, maxLines: maxLinesParam }),
    run: async ({ path, startLine, maxLines }) => {
      const result = await workspace.readFile(path, policy, {
        maxFileBytes: LOCAL_WORKSPACE_MAX_FILE_BYTES,
        maxResponseBytes: LOCAL_WORKSPACE_READ_RESPONSE_BYTES,
        window: { startLine, maxLines },
      });
      if (result.refused) return { path, refused: true, reason: result.reason };
      if ("spilled" in result) return result;
      return {
        path,
        ...result,
        content: neutralizeOutput ? neutralizeToolText(result.content) : result.content,
      };
    },
  });
  const getWorkspaceDiff = defineLocalTool({
    description: descriptions.diff,
    schema: v.object({ path: repoPathParam }),
    run: async ({ path }) => {
      const rel = policy.assertDiff(path);
      const evidence = await workspace.getDiffForPath(rel);
      const diffText = neutralizeOutput ? neutralizeToolText(evidence.diff) : evidence.diff;
      return { path: rel, ...diffEvidenceFields(evidence, diffText) };
    },
  });
  return { readWorkspaceFile, getWorkspaceDiff };
}

function buildVerificationTools(
  workspace: PinnedRepositoryReader,
  findingPaths?: readonly string[],
) {
  const allowedControlPaths = collectVerificationAllowedControlPaths([
    ...workspace.changedFiles.map((file) => file.path),
    ...(findingPaths ?? []),
  ]);
  const policy = createPathPolicy(workspace.agentCwd, {
    kind: "verification",
    allowedControlPaths,
  });
  let cachedSearchPaths:
    | Promise<{ readonly allowedPaths: readonly string[]; readonly filteredCount: number }>
    | undefined;
  const getSearchPaths = async () => {
    if (cachedSearchPaths) return cachedSearchPaths;
    const pending = resolveVerificationSearchPaths(
      workspace.agentCwd,
      workspace.sortedCheckoutPaths,
      policy,
    );
    cachedSearchPaths = pending;
    try {
      return await pending;
    } catch (error) {
      if (cachedSearchPaths === pending) cachedSearchPaths = undefined;
      throw error;
    }
  };
  const { readWorkspaceFile, getWorkspaceDiff } = buildSimpleReadAndDiffTools(
    workspace,
    policy,
    {
      read: "Read a text file from the pull request's repository view. Use startLine and maxLines for long files. Sensitive paths and unrelated control paths are blocked; relevant .github/workflows/*.yml, .github/workflows/*.yaml, Dockerfile, and Dockerfile.* paths are readable.",
      diff: "Return the pull request's base-to-head unified diff for one path, as GitHub reports it. `availability` is `available`, `unchanged`, or `unavailable`, and `reason` says why the diff is missing or partial. An empty `diff` does not prove the path is unchanged. `unchanged` means the changed-file list is complete and does not include the path.",
    },
    true,
  );
  const searchWorkspace = defineLocalTool({
    description:
      "Search the pull request's repository view for literal text, matched case-sensitively. Sensitive paths and unrelated control paths are left out, while relevant .github/workflows/*.yml, .github/workflows/*.yaml, Dockerfile, and Dockerfile.* paths are included, and `filtered: true` says some matches were removed. `truncated: true` means more matches exist, so search for more specific text.",
    schema: v.object({ query: literalQueryParam, maxResults: v.optional(maxResultsParam, 20) }),
    run: async ({ query, maxResults: requested }) => {
      const maxResults = clampMaxResults(requested, LOCAL_WORKSPACE_SEARCH_MAX_MATCHES);
      const { allowedPaths, filteredCount } = await getSearchPaths();
      const fullCoverage = allowedPaths.length === workspace.sortedCheckoutPaths.length;
      const result =
        allowedPaths.length === 0
          ? { matches: [], truncated: false }
          : await workspace.grepLiteral({
              query,
              maxResults,
              maxOutputBytes: LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES,
              ...(fullCoverage ? {} : { paths: allowedPaths }),
            });
      if (filteredCount > 0) {
        logDebug("verification_search_matches_filtered", {
          filteredCount,
          reason: "sensitive_or_control_path",
        });
      }
      return {
        matches: result.matches
          .slice(0, maxResults)
          .map((m) => ({ ...m, text: neutralizeToolText(m.text) })),
        truncated: result.truncated || result.matches.length > maxResults,
        ...(filteredCount > 0 ? { filtered: true } : {}),
      };
    },
  });
  return defineToolset({ readWorkspaceFile, searchWorkspace, getWorkspaceDiff });
}

export function buildWorkspaceTools(
  workspace: PinnedRepositoryReader,
  opts?: Parameters<typeof buildInvestigationTools>[1],
): ReturnType<typeof buildInvestigationTools>;
export function buildWorkspaceTools(params: {
  readonly profile: "verification";
  readonly reader: PinnedRepositoryReader;
  readonly findingPaths?: readonly string[];
}): ReturnType<typeof buildVerificationTools>;
export function buildWorkspaceTools(
  workspace:
    | PinnedRepositoryReader
    | {
        readonly profile: "verification";
        readonly reader: PinnedRepositoryReader;
        readonly findingPaths?: readonly string[];
      },
  opts?: Parameters<typeof buildInvestigationTools>[1],
) {
  if ("profile" in workspace) {
    return buildVerificationTools(workspace.reader, workspace.findingPaths);
  }
  return buildInvestigationTools(workspace, opts);
}
