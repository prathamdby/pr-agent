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
import type { CachedPrDiffIndex } from "../../prWorkspace/reviewDiffIndex.ts";
import {
  REVIEW_SEED_LIST_MAX_ENTRIES,
  REVIEW_SEED_MAX_LINES_PER_FILE,
  REVIEW_SEED_MAX_TOTAL_BYTES,
  REVIEW_SIZE_TIER_LARGE_MIN_CHANGES,
  REVIEW_SIZE_TIER_MEDIUM_MAX_FILES,
  REVIEW_SIZE_TIER_SMALL_MAX_FILES,
  type AnyReviewLens,
  type Config,
} from "../../settings/index.ts";
import {
  createEvidenceLedger,
  recordDeliveredFileRead,
  recordDeliveredWorkspaceEvidence,
  type DeliveredFileRead,
  type EvidenceLedger,
} from "../evidenceLedger.ts";
import type { FindingCheck } from "../findingLifecycle.ts";
import {
  SPECIALIST_IDS,
  type AcceptedPlacement,
  type FindingSource,
  type ReviewCoverage,
  type SpecialistId,
} from "../orchestrator/orchestratorTypes.ts";
import type { RecordPublishStepWithCoordination } from "../publish/reviewPublish.ts";
import type { RepoPolicyResult } from "../repoPolicy.ts";
import type { WorkSource } from "../reviewSchema.ts";

export type PreflightFileEntry = {
  readonly filename: string;
};

export type TrivialChangeGateInput = {
  readonly files: readonly PreflightFileEntry[];
  readonly truncated: boolean;
};

export type TrivialChangeGateResult =
  | { readonly exempt: true }
  | { readonly exempt: false; readonly reason: "truncated" | "empty" | "not_docs_only" };

const ROOT_DOC_STEM = /^(readme|license|changelog)$/i;
const DOCS_DIR_EXTENSIONS = new Set([".md", ".mdx"]);

export function isDocsOnlyPath(filename: string): boolean {
  const base = path.basename(filename);
  const lower = filename.toLowerCase();
  if (lower.startsWith("docs/") && DOCS_DIR_EXTENSIONS.has(path.extname(base).toLowerCase())) {
    return true;
  }
  const ext = path.extname(base).toLowerCase();
  if (ext === "" || ext === ".md") {
    const stem = ext ? base.slice(0, base.length - ext.length) : base;
    if (ROOT_DOC_STEM.test(stem)) return true;
  }
  return lower.startsWith(".github/") && lower.endsWith(".md");
}

export function evaluateTrivialChangeExemption(
  input: TrivialChangeGateInput,
): TrivialChangeGateResult {
  if (input.truncated) return { exempt: false, reason: "truncated" };
  if (input.files.length === 0) return { exempt: false, reason: "empty" };
  for (const file of input.files) {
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

export type ChangedFileSeed = {
  readonly files: readonly ChangedFileSeedEntry[];
  readonly listOmitted: number;
  readonly excerpts: readonly DeliveredFileRead[];
};

export async function buildChangedFileSeed(params: {
  readonly reader: PinnedRepositoryReader;
  readonly headSha: string;
  readonly read: (window: GovernedReadWindow) => Promise<DeliveredFileRead | null>;
  readonly maxFilesForExcerpts?: number;
  readonly maxLinesPerFile?: number;
  readonly maxTotalBytes?: number;
  readonly maxListEntries?: number;
}) {
  const maxFilesForExcerpts = params.maxFilesForExcerpts ?? REVIEW_SIZE_TIER_SMALL_MAX_FILES;
  const maxLinesPerFile = params.maxLinesPerFile ?? REVIEW_SEED_MAX_LINES_PER_FILE;
  const maxTotalBytes = params.maxTotalBytes ?? REVIEW_SEED_MAX_TOTAL_BYTES;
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
  const excerpts: DeliveredFileRead[] = [];
  if (
    params.reader.changedFiles.length > maxFilesForExcerpts ||
    params.reader.stats.truncated ||
    maxTotalBytes <= 0 ||
    maxLinesPerFile <= 0
  ) {
    return { files, listOmitted, excerpts };
  }
  let remainingBytes = maxTotalBytes;
  for (const file of params.reader.changedFiles) {
    if (
      file.status === "deleted" ||
      !params.reader.isPathInCheckout(file.path) ||
      isSensitivePath(file.path)
    ) {
      continue;
    }
    const readResult = await params
      .read({ path: file.path, startLine: 1, endLine: maxLinesPerFile, headSha: params.headSha })
      .catch(() => null);
    if (readResult == null || readResult.content.length === 0) continue;
    const bytes = Buffer.byteLength(readResult.content, "utf8");
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    excerpts.push({ ...readResult, tool: "changed_file_seed" });
  }
  return { files, listOmitted, excerpts };
}

export function recordChangedFileSeed(ledger: EvidenceLedger, seed: ChangedFileSeed) {
  for (const excerpt of seed.excerpts) recordDeliveredFileRead(ledger, excerpt);
}

export function isEmptyChangedFileSeed(seed: ChangedFileSeed): boolean {
  return seed.files.length === 0 && seed.excerpts.length === 0;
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
