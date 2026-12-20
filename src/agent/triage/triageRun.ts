import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AssistantMessage, Tool as PiTool } from "@earendil-works/pi-ai";
import * as v from "valibot";
import { escalatedToolRounds, type EscalationPlan } from "../../agentWork/retryPolicy.ts";
import type { TriageScope } from "../../agentWork/types.ts";
import { AppError, errorMessage } from "../../errors/appError.ts";
import { logDebug } from "../../evlog.ts";
import { initReviewRunMetrics, logFeatureRunCompleted } from "../../review/run/reviewRunMetrics.ts";
import {
  buildTriageUserContent,
  renderTriageRepairPrompt,
  TRIAGE_SUBMIT_ONLY_NUDGE,
  triageSystemPrompt,
} from "../../prompts/featurePrompts.ts";
import type { WritablePrCheckout } from "../../prWorkspace/writablePrCheckout.ts";
import {
  hasAuthorizedMaintainerDecision,
  type BotFindingThread,
} from "../../review/run/reviewPriorFeedback.ts";
import {
  formatTriageValidationError,
  TriagePayloadSchema,
  validateTriageVerdicts,
  type TriagePayload,
} from "../../review/triageSchema.ts";
import {
  MAX_TOOL_ROUNDS_TRIAGE,
  MAX_TRIAGE_FIXES_PER_RUN,
  TRIAGE_COMMIT_BODY_MAX_BULLETS,
  TRIAGE_NEW_FILE_MAX_BYTES,
  TRIAGE_PRE_SUBMIT_NUDGE_ROUNDS,
  TRIAGE_VALIDATION_REPAIR_ROUNDS,
  type Config,
} from "../../settings/index.ts";
import {
  assistantFromText,
  createFeaturePiSession,
  runFeatureAgent,
  type FeatureSessionContext,
} from "../runtime/featureSession.ts";
import { normalizeTextFileEncoding } from "../tools/readWorkspaceTextFile.ts";
import {
  createIdleSubmitState,
  defineLocalTool,
  parseToolInput,
  repoPathParam,
  toToolParameters,
} from "../tools/toolHelpers.ts";
import { buildWorkspaceTools, defineToolset } from "../tools/workspaceToolset.ts";
import {
  assertTriageStagePaths,
  assertTriageWritablePath,
  normalizeRepoRelativePath,
} from "./triagePolicy.ts";

export type TriageCommitError = { readonly threadRootCommentId: number; readonly error: string };

export type TriageWorkspaceToolState = {
  readonly commitByThreadRootCommentId: Map<number, string>;
  readonly commitErrors: TriageCommitError[];
};

export type SubmitTriageState = {
  submitted: boolean;
  lastValidationError: string | null;
  payload: TriagePayload | null;
};

export function createTriageWorkspaceToolState(): TriageWorkspaceToolState {
  return { commitByThreadRootCommentId: new Map(), commitErrors: [] };
}

export function createSubmitTriageState(): SubmitTriageState {
  return createIdleSubmitState<TriagePayload>();
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  for (;;) {
    const found = haystack.indexOf(needle, offset);
    if (found < 0) return count;
    count++;
    offset = found + needle.length;
  }
}

function rawOffsetForNormalizedOffset(raw: string, normalizedOffset: number): number {
  let rawIndex = raw.startsWith("\uFEFF") ? 1 : 0;
  let normalizedIndex = 0;
  while (normalizedIndex < normalizedOffset && rawIndex < raw.length) {
    rawIndex += raw[rawIndex] === "\r" && raw[rawIndex + 1] === "\n" ? 2 : 1;
    normalizedIndex += 1;
  }
  return rawIndex;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildTriageWorkspaceTools(params: {
  readonly cfg: Config;
  readonly checkout: WritablePrCheckout;
  readonly inventory: readonly BotFindingThread[];
  readonly state: TriageWorkspaceToolState;
}) {
  const inventoryIds = new Set(params.inventory.map((t) => t.rootCommentId));
  const implicatedPaths = new Set(params.inventory.map((t) => normalizeRepoRelativePath(t.path)));
  const root = params.checkout.dir;
  const fileSnapshots = new Map<string, string>();

  const editWorkspaceFile = defineLocalTool({
    description:
      "Replace one exact span of text in a file named by a finding in the triage inventory. The tool refuses other files, so the fix stays inside what the finding implicates. Copy oldText from a fresh read and include enough surrounding lines to match exactly once.",
    schema: v.object({
      path: repoPathParam,
      oldText: v.pipe(
        v.string(),
        v.minLength(1),
        v.description("Copy the text to replace exactly from the file, matching one occurrence."),
      ),
      newText: v.pipe(v.string(), v.description("Replacement text. May be empty to delete.")),
    }),
    run: async ({ path, oldText, newText }) => {
      const { fullPath, relativePath: rel } = await assertTriageWritablePath({
        root,
        path,
        mode: "edit",
        implicatedPaths,
      });
      const expectedHash = fileSnapshots.get(rel);
      if (expectedHash === undefined) {
        throw new AppError({
          domain: "triage",
          kind: "file_not_read",
          message: "Read the file with readWorkspaceFile before editing it",
          context: { path: rel },
        });
      }
      const content = await readFile(fullPath, "utf8");
      if (sha256(content) !== expectedHash) {
        throw new AppError({
          domain: "triage",
          kind: "file_changed_since_read",
          message: "File changed on disk since it was last read; re-read before editing",
          context: { path: rel },
        });
      }
      const matches = countOccurrences(content, oldText);
      if (matches === 1) {
        const updated = content.replace(oldText, () => newText);
        await writeFile(fullPath, updated);
        fileSnapshots.set(rel, sha256(updated));
        return { ok: true, path: rel };
      }
      if (matches > 1) {
        throw new AppError({
          domain: "triage",
          kind: "old_text_ambiguous",
          message: "oldText is ambiguous; include more surrounding context",
          context: { path: rel },
        });
      }
      const hadCrlf = content.includes("\r\n");
      if (!content.startsWith("\uFEFF") && !hadCrlf) {
        throw new AppError({
          domain: "triage",
          kind: "old_text_not_found",
          message: "oldText not found; re-read the file",
          context: { path: rel },
        });
      }
      const normalized = normalizeTextFileEncoding(content);
      const normalizedOldText = normalizeTextFileEncoding(oldText);
      const normalizedMatches = countOccurrences(normalized, normalizedOldText);
      if (normalizedMatches !== 1) {
        throw new AppError({
          domain: "triage",
          kind: normalizedMatches === 0 ? "old_text_not_found" : "old_text_ambiguous",
          message:
            normalizedMatches === 0
              ? "oldText not found; re-read the file"
              : "oldText is ambiguous; include more surrounding context",
          context: { path: rel },
        });
      }
      const matchStart = normalized.indexOf(normalizedOldText);
      const rawStart = rawOffsetForNormalizedOffset(content, matchStart);
      const rawEnd = rawOffsetForNormalizedOffset(content, matchStart + normalizedOldText.length);
      const newTextLf = newText.replace(/\r\n/g, "\n");
      const replacement = hadCrlf ? newTextLf.replace(/\n/g, "\r\n") : newTextLf;
      const updated = content.slice(0, rawStart) + replacement + content.slice(rawEnd);
      await writeFile(fullPath, updated);
      fileSnapshots.set(rel, sha256(updated));
      return { ok: true, path: rel };
    },
  });

  const createWorkspaceFile = defineLocalTool({
    description:
      "Create a new file in the writable checkout. Only test files, docs directories, and Markdown files can be created, and an existing path is refused. Use editWorkspaceFile to change an existing file.",
    schema: v.object({
      path: repoPathParam,
      content: v.pipe(
        v.string(),
        v.maxLength(TRIAGE_NEW_FILE_MAX_BYTES),
        v.check(
          (text) => Buffer.byteLength(text, "utf8") <= TRIAGE_NEW_FILE_MAX_BYTES,
          `content must be at most ${TRIAGE_NEW_FILE_MAX_BYTES} UTF-8 bytes`,
        ),
        v.description(`Full file content, at most ${TRIAGE_NEW_FILE_MAX_BYTES} UTF-8 bytes.`),
      ),
    }),
    run: async ({ path, content }) => {
      const { fullPath, relativePath: rel } = await assertTriageWritablePath({
        root,
        path,
        mode: "create",
        implicatedPaths,
      });
      if (await stat(fullPath).catch(() => null)) {
        throw new AppError({
          domain: "triage",
          kind: "path_exists",
          message: "Path already exists",
          context: { path: rel },
        });
      }
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
      fileSnapshots.set(rel, sha256(content));
      return { ok: true, path: rel };
    },
  });

  const commitFix = defineLocalTool({
    description:
      "Commit the fix for one inventory finding. Each finding gets at most one commit, so finish and check the edits for that finding first. The tool returns the commit sha for the fixed verdict in submitTriage and the committed diff. Confirm the diff holds what you intended. Stage only the finding's implicated files or files createWorkspaceFile allows.",
    schema: v.object({
      threadRootCommentId: v.pipe(
        v.number(),
        v.integer(),
        v.gtValue(0),
        v.description("Root comment id of the inventory thread this commit fixes."),
      ),
      files: v.pipe(
        v.array(repoPathParam),
        v.minLength(1),
        v.description("Every file this fix changed or created."),
      ),
      subject: v.pipe(
        v.string(),
        v.minLength(1),
        v.description("Commit subject line describing the fix."),
      ),
      body: v.optional(
        v.pipe(
          v.array(v.pipe(v.string(), v.minLength(1))),
          v.maxLength(TRIAGE_COMMIT_BODY_MAX_BULLETS),
          v.description("Optional commit body bullets, one line each."),
        ),
      ),
    }),
    run: async ({ threadRootCommentId, files, subject, body }) => {
      if (!inventoryIds.has(threadRootCommentId)) {
        throw new AppError({
          domain: "triage",
          kind: "unknown_thread",
          message: "Unknown threadRootCommentId",
          context: { threadRootCommentId },
        });
      }
      if (params.state.commitByThreadRootCommentId.has(threadRootCommentId)) {
        throw new AppError({
          domain: "triage",
          kind: "commit_fix_duplicate",
          message: "commitFix already called for this threadRootCommentId",
          context: { threadRootCommentId },
        });
      }
      if (params.state.commitByThreadRootCommentId.size >= MAX_TRIAGE_FIXES_PER_RUN) {
        throw new AppError({
          domain: "triage",
          kind: "fix_budget_reached",
          message: "Triage fix budget reached",
        });
      }
      const staged = await assertTriageStagePaths({ root, files, implicatedPaths });
      try {
        const result = await params.checkout.commit({ files: [...staged], subject, body });
        params.state.commitByThreadRootCommentId.set(threadRootCommentId, result.sha);
        return result;
      } catch (error) {
        params.state.commitErrors.push({ threadRootCommentId, error: errorMessage(error) });
        throw error;
      }
    },
  });

  const reads = buildWorkspaceTools({ profile: "triage", reader: params.checkout.reader });
  const baseReadWorkspaceFile = reads.executors.readWorkspaceFile;
  const trackedReadWorkspaceFile: typeof baseReadWorkspaceFile = async (input, ctx) => {
    const out = await baseReadWorkspaceFile(input, ctx);
    const usableRead =
      out != null &&
      typeof out === "object" &&
      !("refused" in out && out.refused === true) &&
      !("spilled" in out && out.spilled === true) &&
      !("truncated" in out && out.truncated === true);
    const requestedPath = usableRead && typeof input.path === "string" ? input.path : undefined;
    if (requestedPath !== undefined) {
      const normalized = normalizeRepoRelativePath(requestedPath);
      if (implicatedPaths.has(normalized)) {
        const checked = await assertTriageWritablePath({
          root,
          path: requestedPath,
          mode: "edit",
          implicatedPaths,
        }).catch(() => undefined);
        if (checked !== undefined) {
          const raw = await readFile(checked.fullPath, "utf8").catch(() => undefined);
          if (raw !== undefined) fileSnapshots.set(checked.relativePath, sha256(raw));
        }
      }
    }
    return out;
  };
  const writes = defineToolset({ editWorkspaceFile, createWorkspaceFile, commitFix }, "sequential");
  return {
    piTools: [...reads.piTools, ...writes.piTools],
    executors: {
      ...reads.executors,
      readWorkspaceFile: trackedReadWorkspaceFile,
      ...writes.executors,
    },
  };
}

const SUBMIT_TRIAGE_PARAMETERS = toToolParameters(TriagePayloadSchema);

export function buildSubmitTriageTool(params: {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly inventory: readonly BotFindingThread[];
  readonly checkout: WritablePrCheckout;
  readonly workspaceState: TriageWorkspaceToolState;
  readonly submitState: SubmitTriageState;
}): {
  readonly piTool: PiTool;
  readonly executor: (args: Record<string, unknown>) => Promise<unknown>;
} {
  return {
    piTool: {
      name: "submitTriage",
      description:
        "Record the triage result: one verdict for every inventory thread, judged against the current code. A fixed verdict cites the full sha that commitFix returned for that thread, and every commitFix commit needs a fixed verdict. A rejected submission returns the reasons; correct them and submit again. The first accepted submission is final.",
      parameters: SUBMIT_TRIAGE_PARAMETERS,
    },
    executor: async (args) => {
      if (params.submitState.submitted) {
        logDebug("triage_submit_duplicate_ignored", {
          owner: params.owner,
          repo: params.repo,
          pr: params.prNumber,
        });
        return { ok: true, duplicate: true };
      }
      const parsed = parseToolInput(TriagePayloadSchema, args, {
        toolName: "submitTriage",
        errorTitle: "TriagePayload validation failed:",
      });
      if (!parsed.ok) {
        params.submitState.lastValidationError = parsed.error;
        throw new AppError({ domain: "triage", kind: "validation_failed", message: parsed.error });
      }
      const issues = validateTriageVerdicts({
        payload: parsed.value,
        inventory: params.inventory.map((t) => ({
          threadRootCommentId: t.rootCommentId,
          hasAuthorizedMaintainerDecision: hasAuthorizedMaintainerDecision(t),
        })),
        committedShas: params.checkout.listCommittedShas(),
        commitByThreadRootCommentId: params.workspaceState.commitByThreadRootCommentId,
      });
      if (issues.length > 0) {
        params.submitState.lastValidationError = formatTriageValidationError(issues);
        throw new AppError({
          domain: "triage",
          kind: "validation_failed",
          message: params.submitState.lastValidationError,
        });
      }
      params.submitState.lastValidationError = null;
      params.submitState.submitted = true;
      params.submitState.payload = parsed.value;
      return { ok: true };
    },
  };
}

export type TriageRunResult = {
  readonly lastAssistant: AssistantMessage;
  readonly submitted: boolean;
  readonly payload: TriagePayload | null;
  readonly commitByThreadRootCommentId: ReadonlyMap<number, string>;
  readonly commitErrors: readonly TriageCommitError[];
};

export async function runFullPrTriage(params: {
  readonly cfg: Config;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly checkout: WritablePrCheckout;
  readonly inventory: readonly BotFindingThread[];
  readonly cwd?: string;
  readonly scope?: TriageScope;
  readonly refreshBeforeTool?: (toolName: string) => Promise<void>;
  readonly sessionContext?: FeatureSessionContext;
  readonly escalation?: EscalationPlan;
  readonly signal?: AbortSignal;
}): Promise<TriageRunResult> {
  const { cfg, owner, repo, prNumber } = params;
  initReviewRunMetrics({
    provider: cfg.models.provider,
    model: cfg.models.model,
    mode: "triage",
  });
  const workspaceState = createTriageWorkspaceToolState();
  const submitState = createSubmitTriageState();
  const workspaceTools = buildTriageWorkspaceTools({
    cfg,
    checkout: params.checkout,
    inventory: params.inventory,
    state: workspaceState,
  });
  const submitTool = buildSubmitTriageTool({
    owner,
    repo,
    prNumber,
    inventory: params.inventory,
    checkout: params.checkout,
    workspaceState,
    submitState,
  });
  const rounds = escalatedToolRounds(MAX_TOOL_ROUNDS_TRIAGE, params.escalation);
  const { lastText } = await runFeatureAgent(
    {
      state: submitState,
      shouldContinue: () => !submitState.submitted,
      userContent: buildTriageUserContent({
        owner,
        repo,
        prNumber,
        headSha: params.headSha,
        maxFixesPerRun: MAX_TRIAGE_FIXES_PER_RUN,
        threads: params.inventory,
        scope: params.scope,
      }),
      investigation: { maxToolRounds: rounds, phase: "triage", checkpointId: "triage:triage" },
      finalize: { maxToolRounds: rounds, phase: "triage", checkpointId: "triage:triage" },
      nudge: TRIAGE_SUBMIT_ONLY_NUDGE,
      nudgeRounds: TRIAGE_PRE_SUBMIT_NUDGE_ROUNDS,
      repairRounds: TRIAGE_VALIDATION_REPAIR_ROUNDS,
      repairPrompt: renderTriageRepairPrompt,
    },
    {
      createSession: createFeaturePiSession,
      session: {
        role: "triage",
        cfg,
        cwd: params.cwd,
        systemPrompt: triageSystemPrompt,
        tools: [...workspaceTools.piTools, submitTool.piTool],
        executors: { ...workspaceTools.executors, submitTriage: submitTool.executor },
        refreshBeforeTool: params.refreshBeforeTool,
        sessionContext: params.sessionContext,
        attemptModel: params.escalation?.model,
        hostSignal: params.signal,
      },
    },
  );
  logFeatureRunCompleted("triage_run_completed", {
    owner,
    repo,
    pr: prNumber,
    submitted: submitState.submitted,
    commitCount: workspaceState.commitByThreadRootCommentId.size,
    commitErrorCount: workspaceState.commitErrors.length,
    validationFailed: submitState.lastValidationError != null,
  });
  return {
    lastAssistant: assistantFromText(cfg, lastText, cfg.models.provider),
    submitted: submitState.submitted,
    payload: submitState.payload,
    commitByThreadRootCommentId: workspaceState.commitByThreadRootCommentId,
    commitErrors: [...workspaceState.commitErrors],
  };
}
