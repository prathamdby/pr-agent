import type { CiCheckRunSnapshot, CiLegacyStatus, CiSourceAccess } from "../review/ci.ts";
import {
  CHECK_RUNS_MAX_PAGES,
  CHECK_RUNS_PAGE_SIZE,
  REVIEW_CI_SUMMARY_LOG_MAX_JOBS,
} from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import { installationOctokit, paginateOctokitPagesWithMeta, stopPaginatedPage } from "./appAuth.ts";
import { classifyGithubError, isGithubRateLimitError } from "./githubErrors.ts";
import {
  isConfirmedCapabilityDenial,
  type ReviewCapabilityPolicy,
} from "./installationCapabilities.ts";

export type CheckRunsForHeadResult = {
  readonly checkRuns: CiCheckRunSnapshot[];
  readonly truncated: boolean;
};

export type CiStatusSourceResult = {
  readonly access: CiSourceAccess;
  readonly complete: boolean;
};

export type CiStatusSourcesResult = {
  readonly checkRuns: readonly CiCheckRunSnapshot[];
  readonly legacyStatuses: readonly CiLegacyStatus[];
  readonly checkRunsComplete: boolean;
  readonly legacyStatusesComplete: boolean;
  readonly sources: {
    readonly checks: CiStatusSourceResult;
    readonly statuses: CiStatusSourceResult;
  };
};

export type ListCommitCompareFilesResult = {
  readonly files: string[];
  readonly truncated: boolean;
};

type ActionsJobSnapshot = {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  readonly htmlUrl: string | null;
};

export type ListFailingActionsJobsResult =
  | { readonly ok: true; readonly jobs: readonly ActionsJobSnapshot[] }
  | { readonly ok: false; readonly reason: "actions_permission" };

export type DownloadActionsJobLogsResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "actions_permission" | "empty" };

export const isMissingActionsPermissionError = (error: unknown) =>
  isConfirmedCapabilityDenial(error);
export const isGithubNotFoundError = (error: unknown) => classifyGithubError(error) === "not_found";

async function listCheckRunsForHead(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  expiresAtTs?: number,
): Promise<CheckRunsForHeadResult> {
  const octokit = installationOctokit(token, expiresAtTs);
  const page = { page: 0, truncated: false };
  const runs = await octokit.paginate(
    octokit.rest.checks.listForRef,
    { owner, repo, ref: headSha, filter: "latest", per_page: CHECK_RUNS_PAGE_SIZE },
    (r, done) => stopPaginatedPage(page, r.data, CHECK_RUNS_PAGE_SIZE, CHECK_RUNS_MAX_PAGES, done),
  );
  return {
    truncated: page.truncated,
    checkRuns: runs
      .filter((run) => run.head_sha === headSha)
      .map((run) => ({
        id: run.id,
        name: run.name,
        externalId: run.external_id ?? null,
        appId: run.app?.id ?? null,
        status: run.status,
        conclusion: run.conclusion ?? null,
        htmlUrl: run.html_url ?? null,
        outputTitle: run.output.title ?? null,
        outputSummary: run.output.summary ?? null,
        outputText: run.output.text ?? null,
        startedAt: run.started_at ?? null,
        completedAt: run.completed_at ?? null,
      })),
  };
}

export async function listPullsForHead(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  expiresAtTs?: number,
): Promise<readonly { readonly number: number }[]> {
  const octokit = installationOctokit(token, expiresAtTs);
  const page = { page: 0, truncated: false };
  const pulls = await octokit.paginate(
    octokit.rest.repos.listPullRequestsAssociatedWithCommit,
    { owner, repo, commit_sha: headSha, per_page: 100 },
    (r, done) => stopPaginatedPage(page, r.data, 100, 2, done),
  );
  const expectedOwner = owner.toLowerCase();
  const expectedRepo = repo.toLowerCase();
  return pulls
    .filter((pull) => isSameBaseRepo(pull, expectedOwner, expectedRepo))
    .map((pull) => ({ number: pull.number }));
}

function isSameBaseRepo(pull: unknown, expectedOwner: string, expectedRepo: string): boolean {
  if (!isRecord(pull) || !isRecord(pull.base) || !isRecord(pull.base.repo)) return false;
  const repo = pull.base.repo;
  if (!isRecord(repo.owner)) return false;
  return (
    typeof repo.owner.login === "string" &&
    repo.owner.login.toLowerCase() === expectedOwner &&
    typeof repo.name === "string" &&
    repo.name.toLowerCase() === expectedRepo
  );
}

export async function listLegacyCommitStatusesForHeadDetailed(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  expiresAtTs?: number,
): Promise<{ readonly legacyStatuses: CiLegacyStatus[]; readonly truncated: boolean }> {
  const octokit = installationOctokit(token, expiresAtTs);
  const { items, truncated } = await paginateOctokitPagesWithMeta({
    perPage: CHECK_RUNS_PAGE_SIZE,
    maxPages: CHECK_RUNS_MAX_PAGES,
    fetchPage: async (page, perPage) =>
      (
        await octokit.rest.repos.getCombinedStatusForRef({
          owner,
          repo,
          ref: headSha,
          page,
          per_page: perPage,
        })
      ).data.statuses,
  });
  return {
    truncated,
    legacyStatuses: items.map((s) => ({
      context: s.context,
      state: s.state,
      description: s.description ?? null,
      targetUrl: s.target_url ?? null,
      updatedAt: s.updated_at,
      createdAt: s.created_at,
    })),
  };
}

export async function readCiStatusSources(params: {
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly expiresAtTs?: number;
  readonly capabilityPolicy?: ReviewCapabilityPolicy;
}): Promise<CiStatusSourcesResult> {
  const read = async <T>(
    operation: "checksRead" | "statusesRead",
    fetch: () => Promise<{ readonly items: T[]; readonly complete: boolean }>,
  ): Promise<{ readonly items: T[]; readonly source: CiStatusSourceResult }> => {
    const access = params.capabilityPolicy?.access(operation) ?? "available";
    if (access === "denied") return { items: [], source: { access, complete: false } };
    try {
      const result = await fetch();
      return { items: result.items, source: { access: "available", complete: result.complete } };
    } catch (error) {
      if (isConfirmedCapabilityDenial(error)) {
        await params.capabilityPolicy?.deny(operation);
        return { items: [], source: { access: "denied", complete: false } };
      }
      if (isGithubRateLimitError(error)) throw error;
      return { items: [], source: { access: "unknown", complete: false } };
    }
  };
  const [checks, statuses] = await Promise.all([
    read("checksRead", async () => {
      const r = await listCheckRunsForHead(
        params.token,
        params.owner,
        params.repo,
        params.headSha,
        params.expiresAtTs,
      );
      return { items: r.checkRuns, complete: !r.truncated };
    }),
    read("statusesRead", async () => {
      const r = await listLegacyCommitStatusesForHeadDetailed(
        params.token,
        params.owner,
        params.repo,
        params.headSha,
        params.expiresAtTs,
      );
      return { items: r.legacyStatuses, complete: !r.truncated };
    }),
  ]);
  return {
    checkRuns: checks.items,
    legacyStatuses: statuses.items,
    checkRunsComplete: checks.source.complete,
    legacyStatusesComplete: statuses.source.complete,
    sources: { checks: checks.source, statuses: statuses.source },
  };
}

export async function listCommitCompareFiles(params: {
  readonly token: string;
  readonly tokenExpiresAtTs?: number;
  readonly owner: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
}): Promise<ListCommitCompareFilesResult> {
  const { data } = await installationOctokit(
    params.token,
    params.tokenExpiresAtTs,
  ).rest.repos.compareCommitsWithBasehead({
    owner: params.owner,
    repo: params.repo,
    basehead: `${params.base}...${params.head}`,
  });
  const files = (data.files ?? [])
    .map((f) => f.filename)
    .filter((f): f is string => typeof f === "string" && f.length > 0);
  return { files, truncated: files.length >= 300 };
}

export async function listFailingActionsJobsForHead(
  token: string,
  owner: string,
  repo: string,
  headSha: string,
  expiresAtTs?: number,
): Promise<ListFailingActionsJobsResult> {
  const octokit = installationOctokit(token, expiresAtTs);
  try {
    const runPage = { page: 0, truncated: false };
    const runs = await octokit.paginate(
      octokit.rest.actions.listWorkflowRunsForRepo,
      { owner, repo, head_sha: headSha, per_page: 20 },
      (r, done) => stopPaginatedPage(runPage, r.data, 20, 2, done),
    );
    const jobs: ActionsJobSnapshot[] = [];
    for (const run of runs.filter((r) => r.head_sha === headSha)) {
      if (jobs.length >= REVIEW_CI_SUMMARY_LOG_MAX_JOBS) break;
      const jobPage = { page: 0, truncated: false };
      const runJobs = await octokit.paginate(
        octokit.rest.actions.listJobsForWorkflowRun,
        { owner, repo, run_id: run.id, per_page: 50 },
        (r, done) => stopPaginatedPage(jobPage, r.data, 50, 2, done),
      );
      for (const job of runJobs) {
        if (job.conclusion !== "failure" && job.conclusion !== "timed_out") continue;
        jobs.push({
          id: job.id,
          name: job.name,
          conclusion: job.conclusion,
          htmlUrl: job.html_url ?? null,
        });
        if (jobs.length >= REVIEW_CI_SUMMARY_LOG_MAX_JOBS) break;
      }
    }
    return { ok: true, jobs };
  } catch (error) {
    if (isMissingActionsPermissionError(error)) return { ok: false, reason: "actions_permission" };
    if (isGithubNotFoundError(error)) return { ok: true, jobs: [] };
    throw error;
  }
}

export async function downloadActionsJobLogs(
  token: string,
  owner: string,
  repo: string,
  jobId: number,
  expiresAtTs?: number,
): Promise<DownloadActionsJobLogsResult> {
  const octokit = installationOctokit(token, expiresAtTs);
  try {
    const { data } = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
      owner,
      repo,
      job_id: jobId,
    });
    const text =
      typeof data === "string"
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString("utf8")
          : ArrayBuffer.isView(data)
            ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8")
            : null;
    return text != null && text.trim().length > 0
      ? { ok: true, text }
      : { ok: false, reason: "empty" };
  } catch (error) {
    if (isMissingActionsPermissionError(error)) return { ok: false, reason: "actions_permission" };
    if (isGithubNotFoundError(error)) return { ok: false, reason: "empty" };
    throw error;
  }
}
