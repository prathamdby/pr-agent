import type { RestEndpointMethodTypes } from "@octokit/rest";
import { AppError } from "../errors/appError.ts";
import { GITHUB_PULL_REQUEST_FILES_API_MAX_FILES } from "../settings/index.ts";
import { installationOctokit } from "./appAuth.ts";

export type PullRequestFileEntry = {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly previousFilename?: string;
  readonly patch?: string;
  readonly patchOmitted?: boolean;
};

export type ListPullRequestFilesResult = {
  readonly files: readonly PullRequestFileEntry[];
  readonly truncated: boolean;
  readonly omittedCountLowerBound: number;
  readonly totalChanges: number;
  readonly headSha?: string;
  readonly warning?: string;
};

export type ListPullRequestFilesLimits = {
  readonly maxPrFilesListed: number;
  readonly maxPrFilesPatchBytes: number;
};

type PullRequestFilesProvenance = {
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly maxPrFilesListed: number;
  readonly maxPrFilesPatchBytes: number;
};

const canonicalPullRequestFiles = new WeakMap<
  ListPullRequestFilesResult,
  PullRequestFilesProvenance
>();

export function isCanonicalPullRequestFiles(
  prFiles: ListPullRequestFilesResult,
  expected: {
    readonly owner: string;
    readonly repo: string;
    readonly pullNumber: number;
    readonly limits: ListPullRequestFilesLimits;
  },
): boolean {
  const meta = canonicalPullRequestFiles.get(prFiles);
  if (!meta) return false;
  return (
    meta.owner === expected.owner &&
    meta.repo === expected.repo &&
    meta.pullNumber === expected.pullNumber &&
    meta.maxPrFilesListed === expected.limits.maxPrFilesListed &&
    meta.maxPrFilesPatchBytes === expected.limits.maxPrFilesPatchBytes
  );
}

type Octokit = ReturnType<typeof installationOctokit>;
type GithubFile = RestEndpointMethodTypes["pulls"]["listFiles"]["response"]["data"][number];
export type PullRequestForFileList = {
  readonly title: string;
  readonly body: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly changed_files: number;
  readonly state?: "open" | "closed";
  readonly merged?: boolean;
  readonly merged_at?: string | null;
  readonly head?: {
    readonly sha?: string | null;
    readonly ref?: string;
    readonly repo?: { readonly full_name?: string | null } | null;
  } | null;
  readonly base?: {
    readonly sha?: string | null;
    readonly repo?: { readonly full_name?: string | null } | null;
  } | null;
};

export type PullRequestBranchInfo = {
  readonly headRef: string;
  readonly sameRepo: boolean;
};

export function pullRequestBranchInfo(pullRequest: PullRequestForFileList): PullRequestBranchInfo {
  return {
    headRef: pullRequest.head?.ref ?? "",
    sameRepo: pullRequest.head?.repo?.full_name === pullRequest.base?.repo?.full_name,
  };
}

export function isPullRequestOpenAndUnmerged(pullRequest: PullRequestForFileList): boolean {
  return (
    pullRequest.state === "open" && pullRequest.merged === false && pullRequest.merged_at === null
  );
}

export function assertPullRequestFilesHeadSha(
  prFiles: ListPullRequestFilesResult,
  expectedHeadSha: string,
) {
  if (prFiles.headSha?.toLowerCase() !== expectedHeadSha.toLowerCase()) {
    throw new AppError({
      domain: "github",
      kind: "head_sha_mismatch",
      message: `Pull request head SHA ${prFiles.headSha ?? "unknown"} does not match work item headSha ${expectedHeadSha}`,
    });
  }
}

function resolvePatchForFile(
  rawPatch: string | undefined,
  patchBytes: number,
  maxPatchBytes: number,
): {
  patch: string | undefined;
  patchOmitted: true | undefined;
  patchBytes: number;
  patchOmittedCountDelta: number;
} {
  if (rawPatch == null) {
    return {
      patch: undefined,
      patchOmitted: undefined,
      patchBytes,
      patchOmittedCountDelta: 0,
    };
  }
  const patchLen = Buffer.byteLength(rawPatch, "utf8");
  if (patchBytes + patchLen <= maxPatchBytes) {
    return {
      patch: rawPatch,
      patchOmitted: undefined,
      patchBytes: patchBytes + patchLen,
      patchOmittedCountDelta: 0,
    };
  }
  return {
    patch: undefined,
    patchOmitted: true,
    patchBytes,
    patchOmittedCountDelta: 1,
  };
}

export async function listPullRequestFilesPaginated(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  limits: ListPullRequestFilesLimits,
  pullRequest?: PullRequestForFileList,
): Promise<ListPullRequestFilesResult> {
  const pull =
    pullRequest ??
    (
      await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      })
    ).data;
  const totalChanges = pull.additions + pull.deletions;
  const headSha = pull.head?.sha ?? undefined;

  const files: PullRequestFileEntry[] = [];
  let patchBytes = 0;
  let patchOmittedCount = 0;

  function consumeFilePage(data: readonly GithubFile[]) {
    for (const file of data) {
      if (files.length >= limits.maxPrFilesListed) {
        return;
      }

      const resolved = resolvePatchForFile(
        file.patch ?? undefined,
        patchBytes,
        limits.maxPrFilesPatchBytes,
      );
      patchBytes = resolved.patchBytes;
      patchOmittedCount += resolved.patchOmittedCountDelta;

      files.push(mapGithubFile(file, resolved.patch, resolved.patchOmitted));
    }
  }

  const filesPerPage = 100;
  const maxFilesToList = Math.min(limits.maxPrFilesListed, GITHUB_PULL_REQUEST_FILES_API_MAX_FILES);
  let lastPageSize = 0;
  let probingOverflow = false;
  let overflowLength = 0;
  await octokit.paginate(
    octokit.rest.pulls.listFiles,
    {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: filesPerPage,
    },
    (response, done) => {
      const data = response.data;
      if (probingOverflow) {
        overflowLength = data.length;
        done();
        return data;
      }
      lastPageSize = data.length;
      if (data.length === 0 || data.length < filesPerPage) {
        consumeFilePage(data);
        done();
        return data;
      }
      consumeFilePage(data);
      if (files.length >= maxFilesToList) probingOverflow = true;
      return data;
    },
  );

  let omittedCountLowerBound = Math.max(0, pull.changed_files - files.length);
  if (files.length >= maxFilesToList && lastPageSize === filesPerPage && overflowLength > 0) {
    omittedCountLowerBound = Math.max(omittedCountLowerBound, overflowLength);
  }
  const truncated = omittedCountLowerBound > 0;

  const warnings: string[] = [];
  if (truncated) {
    warnings.push(
      `Change set truncated to ${files.length} files (${omittedCountLowerBound} omitted).`,
    );
  }
  if (patchOmittedCount > 0) {
    warnings.push(
      `Unified diff patches omitted for ${patchOmittedCount} file(s) after ${limits.maxPrFilesPatchBytes} byte cap.`,
    );
  }
  const warning = warnings.length > 0 ? warnings.join(" ") : undefined;

  const result: ListPullRequestFilesResult = {
    files,
    truncated,
    omittedCountLowerBound,
    totalChanges,
    headSha,
    warning,
  };
  canonicalPullRequestFiles.set(result, {
    owner,
    repo,
    pullNumber,
    maxPrFilesListed: limits.maxPrFilesListed,
    maxPrFilesPatchBytes: limits.maxPrFilesPatchBytes,
  });
  return result;
}

function mapGithubFile(
  file: GithubFile,
  patch: string | undefined,
  patchOmitted: true | undefined,
): PullRequestFileEntry {
  return {
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    ...(file.previous_filename ? { previousFilename: file.previous_filename } : {}),
    patch,
    ...(patchOmitted ? { patchOmitted } : {}),
  };
}

export async function fetchPullRequestFiles(
  token: string,
  owner: string,
  repo: string,
  pullNumber: number,
  limits: ListPullRequestFilesLimits,
  pullRequest?: PullRequestForFileList,
  expiresAtTs?: number,
): Promise<ListPullRequestFilesResult> {
  const octokit = installationOctokit(token, expiresAtTs);
  return listPullRequestFilesPaginated(octokit, owner, repo, pullNumber, limits, pullRequest);
}
