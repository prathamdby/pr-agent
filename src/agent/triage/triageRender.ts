import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TriageScope } from "../../agentWork/types.ts";
import { errorCode, errorMessage } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import { escapeTableCellContent, renderTableCode } from "../../github/markdownFormat.ts";
import type { WritablePrCheckout } from "../../prWorkspace/writablePrCheckout.ts";
import type { CiRollup } from "../../review/ci.ts";
import { renderCiRollupMarker } from "../../review/ci.ts";
import { renderPolicySuggestionForDismissed } from "../../review/repoPolicy.ts";
import type { BotFindingThread } from "../../review/run/reviewPriorFeedback.ts";
import type { TriagePayload, TriageVerdict } from "../../review/triageSchema.ts";
import {
  TRIAGE_PREVIEW_SENTINEL,
  TRIAGE_SECRET_SKIP_REASON,
  TRIAGE_SUMMARY_SENTINEL,
} from "../../settings/index.ts";
import {
  pathsFromUnifiedDiff,
  TriageCancelledError,
  TriageClosedPullRequestError,
} from "./triagePolicy.ts";

const exec = promisify(execFile);

export type TriagePreviewHunk = {
  readonly threadRootCommentId: number;
  readonly subject: string;
  readonly body?: readonly string[];
  readonly diff: string;
  readonly binaryContainsSecret?: boolean;
};

export type TriageBulkOutcome = "applied" | "skipped" | "failed";

type CommitDetail = { readonly sha: string; readonly subject: string; readonly diff: string };

function diffStat(diff: string): string {
  const files = new Set<string>(pathsFromUnifiedDiff(diff));
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return `${files.size} files, +${additions} -${deletions}`;
}

function verdictText(verdict: TriageVerdict): string {
  switch (verdict.verdict) {
    case "fixed":
      return `Fixed ${renderTableCode(verdict.commitSha.slice(0, 7))}`;
    case "already-resolved":
      return "Already resolved";
    case "skipped":
      return `Skipped: ${escapeTableCellContent(verdict.reason)}`;
    case "dismissed":
      return "Dismissed";
    default: {
      const exhaustive: never = verdict;
      return exhaustive;
    }
  }
}

export function classifyTriageBulkOutcome(params: {
  readonly verdict?: TriageVerdict;
  readonly hasCommit: boolean;
  readonly commitError: boolean;
  readonly excluded: boolean;
  readonly notInPreview: boolean;
  readonly pushed: boolean;
}): TriageBulkOutcome {
  if (params.excluded || params.notInPreview) return "skipped";
  if (params.commitError || params.verdict == null) return "failed";
  switch (params.verdict.verdict) {
    case "fixed":
      return params.hasCommit && params.pushed ? "applied" : "failed";
    case "already-resolved":
    case "skipped":
    case "dismissed":
      return "skipped";
    default: {
      const exhaustive: never = params.verdict;
      return exhaustive;
    }
  }
}

export function classifyTriageBulkOutcomes(params: {
  readonly inventory: readonly BotFindingThread[];
  readonly payload: TriagePayload;
  readonly commitByThreadRootCommentId: ReadonlyMap<number, string>;
  readonly commitErrors: readonly { readonly threadRootCommentId: number }[];
  readonly excludedIds: ReadonlySet<number>;
  readonly notInPreviewIds: ReadonlySet<number>;
  readonly pushed: boolean;
}): Map<number, TriageBulkOutcome> {
  const verdictById = new Map(params.payload.verdicts.map((v) => [v.threadRootCommentId, v]));
  const errorIds = new Set(params.commitErrors.map((e) => e.threadRootCommentId));
  return new Map(
    params.inventory.map((thread) => [
      thread.rootCommentId,
      classifyTriageBulkOutcome({
        verdict: verdictById.get(thread.rootCommentId),
        hasCommit: params.commitByThreadRootCommentId.has(thread.rootCommentId),
        commitError: errorIds.has(thread.rootCommentId),
        excluded: params.excludedIds.has(thread.rootCommentId),
        notInPreview: params.notInPreviewIds.has(thread.rootCommentId),
        pushed: params.pushed,
      }),
    ]),
  );
}

function elideBinaryPatches(diff: string): string {
  return diff
    .split(/^(?=diff --git )/m)
    .map((section) => {
      const marker = "\nGIT binary patch\n";
      const start = section.indexOf(marker);
      return start < 0 ? section : `${section.slice(0, start)}\nBinary content omitted\n`;
    })
    .join("");
}

export function renderTriagePreview(params: {
  readonly headSha: string;
  readonly inventory: readonly BotFindingThread[];
  readonly hunks: readonly TriagePreviewHunk[];
  readonly payload?: TriagePayload;
  readonly scope?: TriageScope;
  readonly threadRootCommentId?: number;
}): string {
  const verdictById = new Map(params.payload?.verdicts.map((v) => [v.threadRootCommentId, v]));
  const hunkById = new Map(params.hunks.map((h) => [h.threadRootCommentId, h]));
  const lines = [
    TRIAGE_PREVIEW_SENTINEL,
    "",
    params.scope === "thread" ? "Preview scoped to 1 finding." : "Preview of eligible findings.",
    ...(params.threadRootCommentId != null
      ? [`Thread root: \`${params.threadRootCommentId}\``]
      : []),
    `Evaluated head: ${renderTableCode(params.headSha)}`,
    "",
    "Nothing was committed or pushed. Thread state is unchanged.",
    "Next: `/triage all` applies this set. Opt out with `/triage all exclude <thread ids>`.",
    "",
  ];
  for (const thread of params.inventory) {
    const hunk = hunkById.get(thread.rootCommentId);
    lines.push(
      `### ${escapeTableCellContent(thread.titleSnippet)}`,
      "",
      `Thread root: \`${thread.rootCommentId}\` · ${renderTableCode(thread.path)} L${thread.line} · [thread](${thread.threadUrl})`,
      "",
    );
    const verdict = verdictById.get(thread.rootCommentId);
    if (verdict?.verdict === "skipped" && verdict.reason === TRIAGE_SECRET_SKIP_REASON) {
      lines.push(`Skipped: ${verdict.reason}`, "");
    } else if (!hunk?.diff.trim()) {
      lines.push("No would-be diff for this finding.", "");
    } else {
      const shown = elideBinaryPatches(hunk.diff).replace(/```/g, "");
      lines.push(hunk.subject, "", "```diff", shown, "```", "");
    }
  }
  return lines.join("\n");
}

export function renderTriageReport(params: {
  readonly headSha: string;
  readonly inventory: readonly BotFindingThread[];
  readonly payload: TriagePayload;
  readonly commits: readonly CommitDetail[];
  readonly previouslyResolvedCount: number;
  readonly notice?: string;
  readonly scope?: TriageScope;
  readonly threadRootCommentId?: number;
  readonly bulkOutcomes?: ReadonlyMap<number, TriageBulkOutcome>;
  readonly ciRollup?: {
    readonly headSha: string;
    readonly version: number;
    readonly rollup: CiRollup;
  };
}): string {
  const verdictById = new Map(params.payload.verdicts.map((v) => [v.threadRootCommentId, v]));
  const counts = { fixed: 0, "already-resolved": 0, skipped: 0, dismissed: 0 };
  for (const v of params.payload.verdicts) counts[v.verdict] += 1;
  const lines = [
    TRIAGE_SUMMARY_SENTINEL,
    "",
    params.scope === "thread" ? "Scoped to 1 finding." : "Full PR triage.",
    ...(params.threadRootCommentId != null
      ? [`Thread root: \`${params.threadRootCommentId}\``]
      : []),
    `Evaluated head: ${renderTableCode(params.headSha)}`,
    "",
    ...(params.ciRollup != null
      ? [
          `CI: ${renderCiRollupMarker(params.ciRollup.headSha, params.ciRollup.version, params.ciRollup.rollup)}`,
          "",
        ]
      : []),
    ...(params.notice ? [params.notice, ""] : []),
    `${counts.fixed} Fixed · ${counts["already-resolved"]} Already resolved · ${counts.skipped} Skipped · ${counts.dismissed} Dismissed · ${params.previouslyResolvedCount} Previously resolved`,
    "",
  ];
  if (params.commits.length > 0) {
    lines.push("Pushed commits:", "");
    for (const c of params.commits) {
      lines.push(
        `- ${renderTableCode(c.sha.slice(0, 7))} ${escapeTableCellContent(c.subject)} (${diffStat(c.diff)})`,
      );
    }
    lines.push("");
  }
  const showOutcomes = params.bulkOutcomes != null;
  lines.push(
    showOutcomes
      ? "| Severity | Finding | Location | Verdict | Outcome | Thread |"
      : "| Severity | Finding | Location | Verdict | Thread |",
    showOutcomes ? "| --- | --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- |",
  );
  for (const thread of params.inventory) {
    const verdict = verdictById.get(thread.rootCommentId);
    lines.push(
      `| ${[
        thread.severity ?? "unknown",
        escapeTableCellContent(thread.titleSnippet),
        `${renderTableCode(thread.path)} L${thread.line}`,
        verdict ? verdictText(verdict) : "missing",
        ...(showOutcomes ? [params.bulkOutcomes.get(thread.rootCommentId) ?? "skipped"] : []),
        `[thread](${thread.threadUrl})`,
      ].join(" | ")} |`,
    );
  }
  const dismissed = params.payload.verdicts.filter(
    (v): v is Extract<TriageVerdict, { verdict: "dismissed" }> => v.verdict === "dismissed",
  );
  if (dismissed.length > 0) {
    const threadById = new Map(params.inventory.map((t) => [t.rootCommentId, t]));
    lines.push(
      "",
      "### Policy suggestions for dismissed findings",
      "",
      "Commit these to `.pr-agent/*.mdc` to steer future reviews:",
      "",
    );
    for (const v of dismissed) {
      const thread = threadById.get(v.threadRootCommentId);
      if (thread) {
        lines.push(
          renderPolicySuggestionForDismissed({
            filePath: thread.path,
            dismissalEvidence: v.evidence,
          }),
        );
      }
    }
  }
  return lines.join("\n");
}

export function previewHunkHasDiff(hunk: TriagePreviewHunk): boolean {
  return hunk.diff.trim().length > 0;
}

export function remapBulkPayload(params: {
  readonly payload: TriagePayload;
  readonly approvedIds: ReadonlySet<number>;
  readonly appliedCommits: ReadonlyMap<number, string>;
}): TriagePayload {
  const verdicts: TriageVerdict[] = [];
  for (const verdict of params.payload.verdicts) {
    if (!params.approvedIds.has(verdict.threadRootCommentId)) continue;
    if (verdict.verdict === "fixed") {
      const sha = params.appliedCommits.get(verdict.threadRootCommentId);
      if (sha != null) verdicts.push({ ...verdict, commitSha: sha });
    } else {
      verdicts.push(verdict);
    }
  }
  return { verdicts };
}

export async function applyGitDiff(dir: string, diff: string) {
  const scratch = await mkdtemp(join(tmpdir(), "triage-preview-hunk-"));
  const patchPath = join(scratch, "hunk.diff");
  try {
    await writeFile(patchPath, diff.endsWith("\n") ? diff : `${diff}\n`, "utf8");
    await exec("git", ["apply", "-p1", "--whitespace=nowarn", patchPath], {
      cwd: dir,
      timeout: 30_000,
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function resetUncommittedCheckout(dir: string) {
  await exec("git", ["reset", "--hard", "HEAD"], { cwd: dir, timeout: 30_000 });
}

export async function replayPreviewHunks(params: {
  readonly checkout: WritablePrCheckout;
  readonly hunks: readonly TriagePreviewHunk[];
  readonly applyDiff?: (dir: string, diff: string) => Promise<void>;
  readonly resetUncommitted?: (dir: string) => Promise<void>;
}): Promise<{
  readonly commitByThreadRootCommentId: Map<number, string>;
  readonly commitErrors: { readonly threadRootCommentId: number; readonly error: string }[];
}> {
  const applyDiff = params.applyDiff ?? applyGitDiff;
  const resetUncommitted = params.resetUncommitted ?? resetUncommittedCheckout;
  const commitByThreadRootCommentId = new Map<number, string>();
  const commitErrors: { readonly threadRootCommentId: number; readonly error: string }[] = [];
  for (const hunk of params.hunks) {
    const files = pathsFromUnifiedDiff(hunk.diff);
    if (files.length === 0) {
      commitErrors.push({
        threadRootCommentId: hunk.threadRootCommentId,
        error: "preview hunk has no applyable paths",
      });
      continue;
    }
    try {
      await applyDiff(params.checkout.dir, hunk.diff);
      const committed = await params.checkout.commit({
        files,
        subject: hunk.subject,
        ...(hunk.body !== undefined ? { body: hunk.body } : {}),
      });
      commitByThreadRootCommentId.set(hunk.threadRootCommentId, committed.sha);
    } catch (error) {
      try {
        await resetUncommitted(params.checkout.dir);
      } catch (resetError) {
        const code = errorCode(resetError);
        logWarn("triage_preview_reset_failed", {
          threadRootCommentId: hunk.threadRootCommentId,
          errorMessage: errorMessage(resetError),
          ...(code !== undefined ? { errorCode: code } : {}),
        });
      }
      if (error instanceof TriageCancelledError || error instanceof TriageClosedPullRequestError) {
        throw error;
      }
      commitErrors.push({
        threadRootCommentId: hunk.threadRootCommentId,
        error: errorMessage(error),
      });
    }
  }
  return { commitByThreadRootCommentId, commitErrors };
}

export function previewApprovalSets(params: {
  readonly inventory: readonly BotFindingThread[];
  readonly preview: {
    readonly threadRootCommentIds: readonly number[];
    readonly hunks: readonly TriagePreviewHunk[];
  };
  readonly excludeIds: ReadonlySet<number>;
}) {
  const previewIds = new Set(params.preview.threadRootCommentIds);
  const excludedIds = new Set(
    params.inventory
      .filter((t) => params.excludeIds.has(t.rootCommentId))
      .map((t) => t.rootCommentId),
  );
  const notInPreviewIds = new Set(
    params.inventory.filter((t) => !previewIds.has(t.rootCommentId)).map((t) => t.rootCommentId),
  );
  const approvedInventory = params.inventory.filter(
    (t) => previewIds.has(t.rootCommentId) && !params.excludeIds.has(t.rootCommentId),
  );
  const approvedIds = new Set(approvedInventory.map((t) => t.rootCommentId));
  return {
    approvedInventory,
    approvedIds,
    approvedHunks: params.preview.hunks.filter(
      (h) => approvedIds.has(h.threadRootCommentId) && previewHunkHasDiff(h),
    ),
    excludedIds,
    notInPreviewIds,
  };
}
