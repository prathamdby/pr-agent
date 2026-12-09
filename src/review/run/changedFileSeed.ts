import { isSensitivePath } from "../../agent/ask/askSafety.ts";
import type { GovernedReadWindow } from "../../agent/tools/workspaceToolset.ts";
import type { PinnedRepositoryReader } from "../../prWorkspace/repositoryReader.ts";
import {
  recordDeliveredFileRead,
  type DeliveredFileRead,
  type EvidenceLedger,
} from "../findings/evidenceLedger.ts";
import {
  REVIEW_SEED_LIST_MAX_ENTRIES,
  REVIEW_SEED_MAX_LINES_PER_FILE,
  REVIEW_SEED_MAX_TOTAL_BYTES,
  REVIEW_SIZE_TIER_SMALL_MAX_FILES,
} from "../../settings/index.ts";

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
  const files: ChangedFileSeedEntry[] = [];
  for (const file of params.reader.changedFiles.slice(0, listedCount)) {
    files.push({
      path: file.path,
      status: file.status,
      ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
    });
  }
  const listOmitted = Math.max(0, params.reader.changedFiles.length - files.length);
  const excerpts: DeliveredFileRead[] = [];
  const seed = () =>
    ((pinnedReturn: ChangedFileSeed) => pinnedReturn)({ files, listOmitted, excerpts });
  if (
    params.reader.changedFiles.length > maxFilesForExcerpts ||
    params.reader.stats.truncated ||
    maxTotalBytes <= 0 ||
    maxLinesPerFile <= 0
  ) {
    return seed();
  }
  let remainingBytes = maxTotalBytes;
  for (const file of params.reader.changedFiles) {
    if (file.status === "deleted") continue;
    if (!params.reader.isPathInCheckout(file.path)) continue;
    if (isSensitivePath(file.path)) continue;
    const readResult = await params
      .read({
        path: file.path,
        startLine: 1,
        endLine: maxLinesPerFile,
        headSha: params.headSha,
      })
      .catch(() => null);
    if (readResult == null || readResult.content.length === 0) continue;
    const bytes = Buffer.byteLength(readResult.content, "utf8");
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    excerpts.push({ ...readResult, tool: "changed_file_seed" });
  }
  return seed();
}

export function recordChangedFileSeed(ledger: EvidenceLedger, seed: ChangedFileSeed) {
  for (const excerpt of seed.excerpts) recordDeliveredFileRead(ledger, excerpt);
}

export function isEmptyChangedFileSeed(seed: ChangedFileSeed) {
  return ((pinnedReturn: boolean) => pinnedReturn)(
    seed.files.length === 0 && seed.excerpts.length === 0,
  );
}
