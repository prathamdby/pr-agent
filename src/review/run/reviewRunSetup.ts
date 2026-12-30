import path from "node:path";
import type { AssistantMessage, Tool as PiTool } from "@earendil-works/pi-ai";
import type { PgBoss } from "pg-boss";
import { isSensitivePath } from "../../agent/ask/askSafety.ts";
import type { AgentRunnerToolExecutor } from "../../agent/providers.ts";
import type { FeatureSessionContext } from "../../agent/runtime/featureSession.ts";
import {
  buildWorkspaceTools,
  type GovernedReadWindow,
  type ReviewThreadSource,
} from "../../agent/tools/workspaceToolset.ts";
import type { ClassifiedFailure } from "../../errors/classifiedFailure.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import { wrapExecutorsWithRateLimitCircuit } from "../../github/rateLimitCircuit.ts";
import { wrapUntrustedBlock, wrapUntrustedEvidence } from "../../prompts/shared.ts";
import type { LocalPrWorkspace } from "../../prWorkspace/localPrWorkspace.ts";
import type { PinnedRepositoryReader } from "../../prWorkspace/repositoryReader.ts";
import {
  parseCommentableRightLineRanges,
  type CachedPrDiffIndex,
  type CommentableRightLineRanges,
} from "../../prWorkspace/reviewDiffIndex.ts";
import type { PathSymbolEntry } from "../../prWorkspace/workspaceSearch.ts";
import {
  BRIEF_SLICE_MAX_TOTAL_BYTES,
  REVIEW_RISK_PATH_PATTERNS,
  REVIEW_SEED_BYTES_PER_TOKEN,
  REVIEW_SEED_CONTEXT_SHARE,
  REVIEW_SEED_HUNK_CONTEXT_LINES,
  REVIEW_SEED_LIST_MAX_ENTRIES,
  REVIEW_SEED_MAX_DIFF_BYTES,
  REVIEW_SEED_MAX_DIFF_BYTES_PER_FILE,
  REVIEW_SEED_MAX_LINES_PER_FILE,
  REVIEW_SEED_MAX_TOTAL_BYTES,
  REVIEW_SEED_MAX_WINDOW_LINES,
  REVIEW_SEED_OUTPUT_RESERVE_MAX_TOKENS,
  REVIEW_SEED_PROMPT_OVERHEAD_TOKENS,
  REVIEW_SEED_SYMBOL_EXPAND_MAX_LINES,
  REVIEW_SEED_WINDOW_MERGE_GAP,
  REVIEW_SIZE_TIER_LARGE_MIN_CHANGES,
  REVIEW_SIZE_TIER_MEDIUM_MAX_FILES,
  REVIEW_SIZE_TIER_SMALL_MAX_FILES,
  SEED_IO_CONCURRENCY,
  SURROUNDING_CONTEXT_MAX_TOTAL_BYTES,
  type AnyReviewLens,
  type Config,
} from "../../settings/index.ts";
import {
  createEvidenceLedger,
  eligibleOpenedPathFromWorkspaceResult,
  normalizeEvidencePath,
  recordDeliveredFileRead,
  recordDeliveredWorkspaceEvidence,
  type DeliveredFileRead,
  type EvidenceLedger,
} from "../evidenceLedger.ts";
import type { FindingCheck } from "../findingLifecycle.ts";
import type { FindingInventory } from "../findingMarker.ts";
import {
  SPECIALIST_IDS,
  type AcceptedPlacement,
  type FindingSource,
  type ReviewCoverage,
  type SpecialistId,
} from "../orchestrator/orchestratorTypes.ts";
import type { ReviewPublicationPlanCore } from "../publish/reviewPublicationPlan.ts";
import type { RecordPublishStepWithCoordination } from "../publish/reviewPublish.ts";
import type { RepoPolicyResult } from "../repoPolicy.ts";
import type { WorkSource } from "../reviewSchema.ts";

export type PreflightFileEntry = {
  readonly filename: string;
  readonly status?: string;
  readonly previousFilename?: string | null;
};

export type TrivialChangeGateInput = {
  readonly files: readonly PreflightFileEntry[];
  readonly truncated: boolean;
};

export type TrivialChangeGateResult =
  | { readonly exempt: true }
  | { readonly exempt: false; readonly reason: "truncated" | "empty" | "not_docs_only" };

const ROOT_DOC_STEM = /^(readme|license|changelog)$/i;

export function isDocsOnlyPath(filename: string): boolean {
  const normalized = filename.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.includes("..")) return false;
  const lower = normalized.toLowerCase();
  if (lower.startsWith(".github/")) return false;
  const ext = path.extname(normalized).toLowerCase();
  if (ext === ".mdx") return false;
  if (lower.startsWith("docs/") && ext === ".md") {
    return true;
  }
  if (!normalized.includes("/") && (ext === "" || ext === ".md")) {
    const stem = ext ? normalized.slice(0, normalized.length - ext.length) : normalized;
    if (ROOT_DOC_STEM.test(stem)) return true;
  }
  return false;
}

export function evaluateTrivialChangeExemption(
  input: TrivialChangeGateInput,
): TrivialChangeGateResult {
  if (input.truncated) return { exempt: false, reason: "truncated" };
  if (input.files.length === 0) return { exempt: false, reason: "empty" };
  for (const file of input.files) {
    if (file.status !== "added" && file.status !== "modified") {
      return { exempt: false, reason: "not_docs_only" };
    }
    if (file.previousFilename != null) {
      return { exempt: false, reason: "not_docs_only" };
    }
    if (!isDocsOnlyPath(file.filename)) return { exempt: false, reason: "not_docs_only" };
  }
  return { exempt: true };
}

export type ReviewBudgetTier = "small" | "medium" | "large";

export type ReviewSizeBudgetInput = {
  readonly fileCount: number;
  readonly totalChanges: number;
  readonly truncated: boolean;
};

export type ReviewSizeBudget = {
  readonly tier: ReviewBudgetTier;
  readonly truncated: boolean;
  readonly fileCount: number;
  readonly totalChanges: number;
};

export function classifyReviewBudgetTier(input: ReviewSizeBudgetInput): ReviewBudgetTier {
  if (
    input.fileCount > REVIEW_SIZE_TIER_MEDIUM_MAX_FILES ||
    input.totalChanges >= REVIEW_SIZE_TIER_LARGE_MIN_CHANGES
  ) {
    return "large";
  }
  if (input.fileCount > REVIEW_SIZE_TIER_SMALL_MAX_FILES) return "medium";
  return "small";
}

export function buildReviewSizeBudget(input: ReviewSizeBudgetInput): ReviewSizeBudget {
  return {
    tier: classifyReviewBudgetTier(input),
    truncated: input.truncated,
    fileCount: input.fileCount,
    totalChanges: input.totalChanges,
  };
}

export type ChangedFileSeedEntry = {
  readonly path: string;
  readonly status: string;
  readonly oldPath?: string;
};

export type ChangedFileSeedDiff = {
  readonly path: string;
  readonly headSha: string;
  readonly diff: string;
  readonly truncated: boolean;
};

export type ChangedFileSeedExcerpt = DeliveredFileRead & {
  readonly symbol?: string;
};

export type ChangedFileSeed = {
  readonly files: readonly ChangedFileSeedEntry[];
  readonly listOmitted: number;
  readonly diffs?: readonly ChangedFileSeedDiff[];
  readonly excerpts: readonly ChangedFileSeedExcerpt[];
};

export type SeedExcerptWindow = {
  readonly startLine: number;
  readonly endLine: number;
  readonly symbol?: string;
};

const GENERATED_OR_LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "go.sum",
  "gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "uv.lock",
]);
const GENERATED_DIR_SEGMENT_RE = /(?:^|\/)(?:dist|node_modules|vendor|generated|build|\.next)\//i;
const MINIFIED_FILE_RE = /\.min\.(?:js|css|mjs|cjs)$/i;
const HIGH_RISK_PATH_CATEGORIES = ["auth", "security", "migration", "config"] as const;

export function isGeneratedOrLockfilePath(filePath: string): boolean {
  const normalized = normalizeEvidencePath(filePath);
  const base = path.basename(normalized).toLowerCase();
  if (GENERATED_OR_LOCKFILE_BASENAMES.has(base)) return true;
  if (GENERATED_DIR_SEGMENT_RE.test(normalized)) return true;
  return MINIFIED_FILE_RE.test(base);
}

export function changedFileReviewPriority(filePath: string): number {
  const normalized = normalizeEvidencePath(filePath);
  if (REVIEW_RISK_PATH_PATTERNS.test.some((pattern) => pattern.test(normalized))) return 2;
  if (isDocsOnlyPath(normalized)) return 3;
  for (const category of HIGH_RISK_PATH_CATEGORIES) {
    if (REVIEW_RISK_PATH_PATTERNS[category].some((pattern) => pattern.test(normalized))) {
      return 0;
    }
  }
  return 1;
}

export function buildSeedExcerptWindows(
  ranges: CommentableRightLineRanges,
  symbols: readonly PathSymbolEntry[],
  maxLinesPerFile: number,
): SeedExcerptWindow[] {
  if (maxLinesPerFile <= 0) return [];
  if (ranges.length === 0) return [{ startLine: 1, endLine: maxLinesPerFile }];

  const windowCap = Math.min(maxLinesPerFile, REVIEW_SEED_MAX_WINDOW_LINES);
  const boundaries = symbols.filter((sym) => sym.kind !== "variable");
  const raw: SeedExcerptWindow[] = [];

  for (const [rawStart, rawEnd] of ranges) {
    const rStart = Math.max(1, Math.min(rawStart, rawEnd));
    const rEnd = Math.max(rStart, rawEnd);
    let enclosing: PathSymbolEntry | undefined;
    let next: PathSymbolEntry | undefined;
    for (const sym of boundaries) {
      if (sym.line <= rStart) enclosing = sym;
      else if (sym.line > rEnd) {
        next = sym;
        break;
      }
    }
    const enclosingSymbol =
      enclosing != null && rStart - enclosing.line <= REVIEW_SEED_SYMBOL_EXPAND_MAX_LINES
        ? enclosing
        : undefined;
    const nextSymbol =
      next != null && next.line - 1 - rEnd <= REVIEW_SEED_SYMBOL_EXPAND_MAX_LINES
        ? next
        : undefined;
    let wStart =
      enclosingSymbol != null
        ? enclosingSymbol.line
        : Math.max(1, rStart - REVIEW_SEED_HUNK_CONTEXT_LINES);
    let wEnd =
      nextSymbol != null
        ? Math.max(rEnd, nextSymbol.line - 1)
        : rEnd + REVIEW_SEED_HUNK_CONTEXT_LINES;

    if (wEnd - wStart + 1 > windowCap) {
      if (rEnd - rStart + 1 >= windowCap) {
        wStart = rStart;
        wEnd = rStart + windowCap - 1;
      } else if (rEnd - wStart + 1 <= windowCap) {
        wEnd = wStart + windowCap - 1;
      } else {
        wStart = Math.max(1, rEnd - windowCap + 1);
        wEnd = wStart + windowCap - 1;
      }
    }

    raw.push({
      startLine: wStart,
      endLine: wEnd,
      ...(enclosingSymbol != null ? { symbol: enclosingSymbol.name } : {}),
    });
  }

  raw.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);

  const merged: SeedExcerptWindow[] = [];
  for (const win of raw) {
    const prev = merged.at(-1);
    if (
      prev != null &&
      win.startLine <= prev.endLine + REVIEW_SEED_WINDOW_MERGE_GAP &&
      Math.max(prev.endLine, win.endLine) - prev.startLine + 1 <= maxLinesPerFile
    ) {
      const symbolParts = [prev.symbol, win.symbol].filter(
        (value): value is string => value != null && value.length > 0,
      );
      const joined = [...new Set(symbolParts)].join(", ");
      const symbol = joined.length > 0 && joined.length <= 120 ? joined : prev.symbol;
      merged[merged.length - 1] = {
        startLine: prev.startLine,
        endLine: Math.max(prev.endLine, win.endLine),
        ...(symbol != null ? { symbol } : {}),
      };
    } else {
      merged.push(win);
    }
  }

  const bounded: SeedExcerptWindow[] = [];
  let remaining = maxLinesPerFile;
  for (const win of merged) {
    if (remaining <= 0) break;
    const span = win.endLine - win.startLine + 1;
    if (span <= remaining) {
      bounded.push(win);
      remaining -= span;
    } else {
      bounded.push({ ...win, endLine: win.startLine + remaining - 1 });
      break;
    }
  }
  return bounded;
}

export function reviewSeedByteBudgetForModelWindow(
  modelWindow: { readonly contextWindow: number; readonly maxTokens?: number } | undefined,
): number {
  const defaultTotal =
    REVIEW_SEED_MAX_DIFF_BYTES +
    REVIEW_SEED_MAX_TOTAL_BYTES +
    Math.max(SURROUNDING_CONTEXT_MAX_TOTAL_BYTES, BRIEF_SLICE_MAX_TOTAL_BYTES);
  if (
    modelWindow == null ||
    !Number.isFinite(modelWindow.contextWindow) ||
    modelWindow.contextWindow <= 0
  ) {
    return defaultTotal;
  }
  const maxOutputTokens =
    modelWindow.maxTokens != null &&
    Number.isFinite(modelWindow.maxTokens) &&
    modelWindow.maxTokens > 0
      ? Math.min(modelWindow.maxTokens, REVIEW_SEED_OUTPUT_RESERVE_MAX_TOKENS)
      : 0;
  const availableTokens = Math.max(
    0,
    modelWindow.contextWindow - maxOutputTokens - REVIEW_SEED_PROMPT_OVERHEAD_TOKENS,
  );
  const budgeted = Math.floor(
    availableTokens * REVIEW_SEED_CONTEXT_SHARE * REVIEW_SEED_BYTES_PER_TOKEN,
  );
  return Math.min(defaultTotal, budgeted);
}

export function changedFileSeedByteSize(seed: ChangedFileSeed): number {
  let bytes = 0;
  for (const diff of seed.diffs ?? []) {
    bytes += Buffer.byteLength(diff.diff, "utf8");
  }
  for (const excerpt of seed.excerpts) {
    bytes += Buffer.byteLength(excerpt.content, "utf8");
  }
  return bytes;
}

export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = [];
  const entries = items.entries();
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (const [index, item] of entries) {
        results[index] = await fn(item, index);
      }
    }),
  );
  return results;
}

export async function buildChangedFileSeed(params: {
  readonly reader: PinnedRepositoryReader;
  readonly headSha: string;
  readonly read: (window: GovernedReadWindow) => Promise<DeliveredFileRead | null>;
  readonly maxFilesForExcerpts?: number;
  readonly maxLinesPerFile?: number;
  readonly maxTotalBytes?: number;
  readonly maxDiffBytes?: number;
  readonly maxDiffBytesPerFile?: number;
  readonly maxListEntries?: number;
}) {
  const maxLinesPerFile = params.maxLinesPerFile ?? REVIEW_SEED_MAX_LINES_PER_FILE;
  const maxTotalBytes = params.maxTotalBytes ?? REVIEW_SEED_MAX_TOTAL_BYTES;
  const maxDiffBytes = params.maxDiffBytes ?? (maxTotalBytes <= 0 ? 0 : REVIEW_SEED_MAX_DIFF_BYTES);
  const maxDiffBytesPerFile = params.maxDiffBytesPerFile ?? REVIEW_SEED_MAX_DIFF_BYTES_PER_FILE;
  const maxListEntries = params.maxListEntries ?? REVIEW_SEED_LIST_MAX_ENTRIES;
  const listedCount = maxListEntries > 0 ? maxListEntries : 0;
  const files: ChangedFileSeedEntry[] = params.reader.changedFiles
    .slice(0, listedCount)
    .map((file) => ({
      path: file.path,
      status: file.status,
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
    }));
  const listOmitted = Math.max(0, params.reader.changedFiles.length - files.length);
  const diffs: ChangedFileSeedDiff[] = [];
  const excerpts: ChangedFileSeedExcerpt[] = [];
  if (
    (params.maxFilesForExcerpts !== undefined && params.maxFilesForExcerpts <= 0) ||
    (maxTotalBytes <= 0 && maxDiffBytes <= 0)
  ) {
    return { files, listOmitted, diffs, excerpts };
  }

  const prioritized = params.reader.changedFiles.toSorted(
    (a, b) => changedFileReviewPriority(a.path) - changedFileReviewPriority(b.path),
  );
  const diffRangesByPath = new Map<string, CommentableRightLineRanges>();

  const eligibleDiffFiles =
    maxDiffBytes > 0
      ? prioritized.filter(
          (file) => !isSensitivePath(file.path) && !isGeneratedOrLockfilePath(file.path),
        )
      : [];
  let remainingDiffBytes = Math.max(0, maxDiffBytes);
  let consecutiveDiffBudgetSkips = 0;
  for (
    let diffOffset = 0;
    diffOffset < eligibleDiffFiles.length &&
    remainingDiffBytes > 0 &&
    consecutiveDiffBudgetSkips < SEED_IO_CONCURRENCY / 2;
    diffOffset += SEED_IO_CONCURRENCY
  ) {
    const wave = eligibleDiffFiles.slice(diffOffset, diffOffset + SEED_IO_CONCURRENCY);
    const fetchedWave = await Promise.all(
      wave.map(async (file) => ({
        file,
        diffResult: await params.reader.getDiffForPath(file.path).catch(() => null),
      })),
    );
    for (const { file, diffResult } of fetchedWave) {
      if (remainingDiffBytes <= 0) break;
      if (
        diffResult == null ||
        diffResult.availability !== "available" ||
        diffResult.diff.length === 0
      ) {
        continue;
      }
      const parsedRanges = parseCommentableRightLineRanges(diffResult.diff);
      if (parsedRanges.length > 0) diffRangesByPath.set(file.path, parsedRanges);
      const bytes = Buffer.byteLength(diffResult.diff, "utf8");
      if (bytes > maxDiffBytesPerFile) continue;
      if (bytes > remainingDiffBytes) {
        consecutiveDiffBudgetSkips += 1;
        continue;
      }
      consecutiveDiffBudgetSkips = 0;
      remainingDiffBytes -= bytes;
      diffs.push({
        path: file.path,
        headSha: params.headSha,
        diff: diffResult.diff,
        truncated: diffResult.reason === "workspace_diff_byte_cap",
      });
    }
  }

  if (maxTotalBytes <= 0 || maxLinesPerFile <= 0) {
    return { files, listOmitted, diffs, excerpts };
  }

  const eligibleExcerptFiles = prioritized.filter(
    (file) =>
      file.status !== "deleted" &&
      params.reader.isPathInCheckout(file.path) &&
      !isSensitivePath(file.path) &&
      !isGeneratedOrLockfilePath(file.path),
  );
  await params.reader.whenSymbolIndexReady?.();
  const maxExcerptFiles = params.maxFilesForExcerpts;
  const excerptPlans = eligibleExcerptFiles.map((file) => {
    const indexedRanges = params.reader.diffIndex.files.get(file.path)?.commentableRightLineRanges;
    const ranges =
      indexedRanges != null && indexedRanges.length > 0
        ? indexedRanges
        : (diffRangesByPath.get(file.path) ?? []);
    const symbols = params.reader.lookupSymbolsInFile?.(file.path) ?? [];
    return { file, windows: buildSeedExcerptWindows(ranges, symbols, maxLinesPerFile) };
  });

  let remainingBytes = maxTotalBytes;
  let filesWithExcerpts = 0;
  let consecutiveExcerptBudgetSkips = 0;
  let planOffset = 0;
  while (
    planOffset < excerptPlans.length &&
    remainingBytes > 0 &&
    consecutiveExcerptBudgetSkips < SEED_IO_CONCURRENCY / 2
  ) {
    if (maxExcerptFiles !== undefined && filesWithExcerpts >= maxExcerptFiles) break;
    const waveFileLimit =
      maxExcerptFiles !== undefined
        ? Math.min(SEED_IO_CONCURRENCY, maxExcerptFiles - filesWithExcerpts)
        : SEED_IO_CONCURRENCY;
    const fileWave = excerptPlans.slice(planOffset, planOffset + waveFileLimit);
    planOffset += fileWave.length;

    const waveRequests: Array<{
      readonly waveIndex: number;
      readonly filePath: string;
      readonly win: SeedExcerptWindow;
    }> = [];
    for (const [waveIndex, plan] of fileWave.entries()) {
      for (const win of plan.windows) {
        waveRequests.push({ waveIndex, filePath: plan.file.path, win });
      }
    }

    const deliveredByWaveIndex = new Map<
      number,
      Array<{ readonly startLine: number; readonly endLine: number }>
    >();
    const addedInWave = new Set<number>();
    for (
      let reqOffset = 0;
      reqOffset < waveRequests.length && remainingBytes > 0;
      reqOffset += SEED_IO_CONCURRENCY
    ) {
      if (maxExcerptFiles !== undefined && filesWithExcerpts >= maxExcerptFiles) break;
      const reqBatch = waveRequests.slice(reqOffset, reqOffset + SEED_IO_CONCURRENCY);
      const batchReads = await Promise.all(
        reqBatch.map(async (req) => ({
          ...req,
          readResult: await params
            .read({
              path: req.filePath,
              startLine: req.win.startLine,
              endLine: req.win.endLine,
              headSha: params.headSha,
              allowLineWindowTruncation: true,
            })
            .catch(() => null),
        })),
      );
      for (const { waveIndex, win, readResult } of batchReads) {
        if (remainingBytes <= 0) break;
        if (
          maxExcerptFiles !== undefined &&
          !addedInWave.has(waveIndex) &&
          filesWithExcerpts >= maxExcerptFiles
        ) {
          continue;
        }
        if (readResult == null || readResult.content.length === 0) continue;
        const deliveredForFile = deliveredByWaveIndex.get(waveIndex) ?? [];
        if (
          deliveredForFile.some(
            (seen) => seen.startLine <= readResult.startLine && seen.endLine >= readResult.endLine,
          )
        ) {
          continue;
        }
        const bytes = Buffer.byteLength(readResult.content, "utf8");
        if (bytes > remainingBytes) {
          consecutiveExcerptBudgetSkips += 1;
          continue;
        }
        consecutiveExcerptBudgetSkips = 0;
        remainingBytes -= bytes;
        deliveredForFile.push({ startLine: readResult.startLine, endLine: readResult.endLine });
        deliveredByWaveIndex.set(waveIndex, deliveredForFile);
        excerpts.push({
          ...readResult,
          tool: "changed_file_seed",
          ...(win.symbol != null ? { symbol: win.symbol } : {}),
        });
        if (!addedInWave.has(waveIndex)) {
          addedInWave.add(waveIndex);
          filesWithExcerpts += 1;
        }
      }
    }
  }
  return { files, listOmitted, diffs, excerpts };
}

export function recordChangedFileSeed(ledger: EvidenceLedger, seed: ChangedFileSeed) {
  for (const excerpt of seed.excerpts) recordDeliveredFileRead(ledger, excerpt);
  for (const diff of seed.diffs ?? []) {
    recordDeliveredWorkspaceEvidence(
      { path: diff.path, diff: diff.diff, availability: "available" },
      { tool: "changed_file_diff_seed", ledger, headSha: diff.headSha },
    );
  }
}

export function isEmptyChangedFileSeed(seed: ChangedFileSeed): boolean {
  return seed.files.length === 0 && (seed.diffs?.length ?? 0) === 0 && seed.excerpts.length === 0;
}

export type ReviewRunParams = {
  readonly cfg: Config;
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly mode?: AnyReviewLens;
  readonly userSupplement?: string;
  readonly trustedContext?: string;
  readonly cwd?: string;
  readonly workspace: LocalPrWorkspace;
  readonly shouldLinkToSummary?: boolean;
  readonly progressCommentIdHint?: number | null;
  readonly hasDescriptionReviewMap?: boolean;
  readonly initialPublishState?: {
    readonly published?: boolean;
    readonly inlineReviewIds?: readonly number[];
    readonly threadCallCount?: number;
  };
  readonly recordPublishStep?: RecordPublishStepWithCoordination;
  readonly shouldAbortPublish?: () => Promise<boolean>;
  readonly workItemId?: string;
  readonly resumedPlacements?: readonly AcceptedPlacement[];
  readonly sessionContext?: FeatureSessionContext;
  readonly boss?: PgBoss;
  readonly reviewSource?: WorkSource;
  readonly staleHeadRescheduled?: boolean;
  readonly publishAbortState?: { readonly staleHead?: boolean };
  readonly severityFloor?: number;
  readonly repoPolicy?: RepoPolicyResult;
  readonly botUserId?: number;
  readonly signal?: AbortSignal;
};

export type ReviewRunResult = {
  readonly lastAssistant: AssistantMessage;
  readonly published: boolean;
  readonly publishAttempts: number;
  readonly publishStepCount: number;
  readonly publishSuperseded: boolean;
  readonly stopReason?: "superseded" | "stale_head" | "host_abort" | "cancelled";
  readonly lastFailure?: ClassifiedFailure;
  readonly findingCheck?: FindingCheck;
  readonly coverage?: ReviewCoverage;
  readonly publicationPlan?: ReviewPublicationPlanCore;
  readonly failureNoticeNeeded?: boolean;
  readonly findingInventory?: FindingInventory;
};

export type ReviewRunSetup = {
  readonly orchestratorUserContent: string;
  readonly trustedContext: string;
  readonly workspaceTools: {
    readonly piTools: PiTool[];
    readonly executors: Record<string, AgentRunnerToolExecutor>;
  };
  readonly createSpecialistWorkspaceTools: (
    specialist: SpecialistId,
    reviewThreads: ReviewThreadSource,
  ) => {
    readonly piTools: PiTool[];
    readonly executors: Record<string, AgentRunnerToolExecutor>;
  };
  readonly createJudgmentWorkspaceTools?: (
    label: string,
    reviewThreads: ReviewThreadSource,
  ) => {
    readonly piTools: PiTool[];
    readonly executors: Record<string, AgentRunnerToolExecutor>;
  };
  readonly disposeSpillFiles: () => Promise<readonly string[]>;
  readonly cachedDiffIndex: CachedPrDiffIndex;
  readonly evidenceLedger: EvidenceLedger;
  readonly specialistLedgers: Readonly<Record<SpecialistId, EvidenceLedger>>;
  readonly prSurface: PrSurface;
  readonly bindReviewThreads: (source: ReviewThreadSource) => void;
};

function serializeToolOutput(result: unknown): string {
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result, null, 2) || String(result);
  } catch {
    return String(result);
  }
}

function wrapReviewToolExecutors(
  executors: Record<string, AgentRunnerToolExecutor>,
  options: { readonly evidenceLedger: EvidenceLedger; readonly headSha: string },
): Record<string, AgentRunnerToolExecutor> {
  return Object.fromEntries(
    Object.entries(executors).map(([name, executor]) => [
      name,
      async (args, ctx?) => {
        const result = await executor(args, ctx);
        if (ctx?.nestedInCodemode) {
          const openedPath = eligibleOpenedPathFromWorkspaceResult(result);
          if (openedPath) {
            ctx.stageCodemodeCommit?.(`opened:${openedPath}`, () => {
              options.evidenceLedger.noteOpened(openedPath);
            });
          }
          return result;
        }
        recordDeliveredWorkspaceEvidence(result, {
          tool: name,
          ledger: options.evidenceLedger,
          headSha: options.headSha,
        });
        return wrapUntrustedEvidence("tool." + name, serializeToolOutput(result));
      },
    ]),
  );
}

function reviewWorkspaceView(
  localTools: {
    readonly piTools: readonly PiTool[];
    readonly executors: Record<string, AgentRunnerToolExecutor>;
  },
  options: { readonly evidenceLedger: EvidenceLedger; readonly headSha: string },
) {
  return {
    piTools: [...localTools.piTools],
    executors: wrapReviewToolExecutors(
      wrapExecutorsWithRateLimitCircuit(localTools.executors),
      options,
    ),
  };
}

function buildOrchestratorUserContent(params: {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly userSupplement?: string;
  readonly trustedContext?: string;
}): string {
  return [
    `Target repository: ${params.owner}/${params.repo}`,
    `Pull request #: ${params.prNumber}`,
    `Head commit SHA: ${params.headSha}`,
    params.userSupplement
      ? `\n${wrapUntrustedBlock("user_supplement", params.userSupplement)}\n`
      : "",
    params.trustedContext ? `\n${params.trustedContext}\n` : "",
  ].join("\n");
}

export function ledgerForFindingSource(
  source: FindingSource,
  ledgers: {
    readonly orchestrator: EvidenceLedger;
    readonly specialists: Readonly<Record<SpecialistId, EvidenceLedger>>;
  },
): EvidenceLedger {
  return source === "review" ? ledgers.orchestrator : ledgers.specialists[source];
}

export function buildReviewRunSetup(params: {
  cfg: Config;
  prSurface: PrSurface;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  userSupplement?: string;
  trustedContext?: string;
  workspace: LocalPrWorkspace;
  workItemId?: string;
}): ReviewRunSetup {
  const { prSurface, owner, repo, prNumber, headSha, userSupplement, trustedContext } = params;
  const cachedDiffIndex: CachedPrDiffIndex = params.workspace.reader.diffIndex;
  const evidenceLedger = createEvidenceLedger(headSha);
  const specialistLedgers = Object.fromEntries(
    SPECIALIST_IDS.map((specialist) => [specialist, createEvidenceLedger(headSha)]),
  ) as Record<SpecialistId, EvidenceLedger>;
  const reviewThreadSource: { current: ReviewThreadSource } = { current: () => [] };
  const specialistDisposals: Array<() => Promise<readonly string[]>> = [];
  const investigationOptions = (toolCall: string, reviewThreads: ReviewThreadSource) => ({
    headSha,
    reviewThreads,
    ...(params.workItemId != null
      ? { spillScope: { workItemId: params.workItemId, toolCall } }
      : {}),
  });
  const localTools = buildWorkspaceTools(
    params.workspace.reader,
    investigationOptions("readWorkspaceFile", () => reviewThreadSource.current()),
  );
  const workspaceTools = reviewWorkspaceView(localTools, { evidenceLedger, headSha });

  return {
    orchestratorUserContent: buildOrchestratorUserContent({
      owner,
      repo,
      prNumber,
      headSha,
      userSupplement,
      trustedContext,
    }),
    trustedContext: trustedContext ?? "",
    workspaceTools,
    createSpecialistWorkspaceTools(specialist, reviewThreads) {
      const tools = buildWorkspaceTools(
        params.workspace.reader,
        investigationOptions(`readWorkspaceFile:${specialist}`, reviewThreads),
      );
      specialistDisposals.push(tools.disposeSpillFiles);
      return reviewWorkspaceView(tools, {
        evidenceLedger: specialistLedgers[specialist],
        headSha,
      });
    },
    createJudgmentWorkspaceTools(label, reviewThreads) {
      const tools = buildWorkspaceTools(
        params.workspace.reader,
        investigationOptions("readWorkspaceFile:judgment:" + label, reviewThreads),
      );
      specialistDisposals.push(tools.disposeSpillFiles);
      return reviewWorkspaceView(tools, { evidenceLedger, headSha });
    },
    disposeSpillFiles: async () => {
      const own = await localTools.disposeSpillFiles();
      const extra = await Promise.all(specialistDisposals.splice(0).map((dispose) => dispose()));
      return [...own, ...extra.flat()];
    },
    cachedDiffIndex,
    evidenceLedger,
    specialistLedgers,
    prSurface,
    bindReviewThreads(source) {
      reviewThreadSource.current = source;
    },
  };
}
