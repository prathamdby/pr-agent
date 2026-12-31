import type { Pool } from "pg";
import type { CodeAnchor, ReplyTarget } from "../../agentWork/types.ts";
import { loadPrHeadCiState } from "../../agentWork/prHeadCiState.ts";
import { logInfo } from "../../evlog.ts";
import { initReviewRunMetrics, logFeatureRunCompleted } from "../../review/run/reviewRunMetrics.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import {
  runWithRateLimitCircuit,
  wrapExecutorsWithRateLimitCircuit,
} from "../../github/rateLimitCircuit.ts";
import {
  ASK_RETRY_NUDGE,
  ASK_SHORTEN_NUDGE,
  buildAskSystemPrompt,
  buildAskUserContent,
} from "../../prompts/featurePrompts.ts";
import type { LocalPrWorkspace } from "../../prWorkspace/localPrWorkspace.ts";
import {
  ASK_FAILURE_MESSAGE,
  ASK_META_REFUSAL,
  MAX_ASK_FINALIZE_ROUNDS,
  MAX_ASK_TOOL_ROUNDS,
  type Config,
} from "../../settings/index.ts";
import type {
  DiscussionTrigger,
  PullRequestDiscussion,
} from "../discussion/pullRequestDiscussion.ts";
import { mergeExactUsage, type AgentRunnerUsageMetadata } from "../providers.ts";
import {
  createFeaturePiSession,
  openRunRateLimitCircuit,
  type FeatureSessionContext,
} from "../runtime/featureSession.ts";
import { buildWorkspaceTools } from "../tools/workspaceToolset.ts";
import { classifyAskQuestionIntent, createAskPathGate, formatAskReply } from "./askSafety.ts";

export type AskCiState = {
  readonly rollup: string;
  readonly version: number;
  readonly checks: readonly {
    readonly name: string;
    readonly source: "check_run" | "status";
    readonly status: string;
    readonly conclusion: string | null;
  }[];
};

export type AskRunParams = {
  cfg: Config;
  prSurface: PrSurface;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  question: string;
  replyTarget: ReplyTarget;
  codeAnchor?: CodeAnchor;
  discussion: PullRequestDiscussion;
  discussionTrigger?: DiscussionTrigger;
  cwd?: string;
  workspace: LocalPrWorkspace;
  sessionContext?: FeatureSessionContext;
  pool?: Pool;
  ciState?: AskCiState;
  signal?: AbortSignal;
  onPartialUsage?: (usage: AgentRunnerUsageMetadata | undefined) => void;
};

export type AskRunResult = {
  answer: string;
  replied: boolean;
  usage?: AgentRunnerUsageMetadata;
};

async function loadAskCiState(
  pool: AskRunParams["pool"],
  owner: string,
  repo: string,
  headSha: string,
): Promise<AskCiState | undefined> {
  if (pool == null) return undefined;
  const row = await loadPrHeadCiState(pool, owner, repo, headSha);
  if (row == null) return { rollup: "none", version: 0, checks: [] };
  return {
    rollup: row.rollup,
    version: row.version,
    checks: Object.values(row.checks).map((fact) => ({
      name: fact.name,
      source: fact.source,
      status: fact.status,
      conclusion: fact.conclusion,
    })),
  };
}

export async function runAskRun(params: AskRunParams): Promise<AskRunResult> {
  const { cfg, question, replyTarget } = params;
  if (classifyAskQuestionIntent(question) === "bot_meta") {
    logInfo("ask_meta_refusal", { owner: params.owner, repo: params.repo, pr: params.prNumber });
    logInfo("ask_run_completed", {
      toolRounds: 0,
      rateLimitCircuitOpened: false,
      hasAnswer: true,
      metaRefusal: true,
    });
    return {
      answer: formatAskReply({ question, answer: ASK_META_REFUSAL, replyTarget }),
      replied: true,
    };
  }

  const circuit = await openRunRateLimitCircuit({
    pool: params.sessionContext?.pool,
    installationId: params.sessionContext?.installationId ?? 0,
    type: "ask",
  });

  initReviewRunMetrics({
    provider: cfg.models.provider,
    model: cfg.models.model,
    mode: "ask",
  });

  return runWithRateLimitCircuit(circuit, async () => {
    const bundle = buildWorkspaceTools(params.workspace.reader, {
      pathGate: createAskPathGate(),
      extraAllowedPaths: params.codeAnchor?.path ? [params.codeAnchor.path] : undefined,
    });
    let observedEventUsage: AskRunResult["usage"];
    const session = await createFeaturePiSession({
      role: "ask",
      cfg,
      cwd: params.cwd,
      systemPrompt: buildAskSystemPrompt(),
      tools: bundle.piTools,
      executors: wrapExecutorsWithRateLimitCircuit(bundle.executors),
      sessionContext: params.sessionContext,
      hostSignal: params.signal,
      eventSink: (event) => {
        if (event.kind !== "usage") return;
        if (
          !(
            (event.totalTokens ?? 0) > 0 ||
            (event.inputTokens ?? 0) > 0 ||
            (event.outputTokens ?? 0) > 0
          )
        ) {
          return;
        }
        observedEventUsage = mergeExactUsage(observedEventUsage, {
          estimated: false,
          ...(event.inputTokens !== undefined ? { inputTokens: event.inputTokens } : {}),
          ...(event.outputTokens !== undefined ? { outputTokens: event.outputTokens } : {}),
          ...(event.cacheReadTokens !== undefined
            ? { cacheReadTokens: event.cacheReadTokens }
            : {}),
          ...(event.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: event.cacheWriteTokens }
            : {}),
          ...(event.cacheWrite1hTokens !== undefined
            ? { cacheWrite1hTokens: event.cacheWrite1hTokens }
            : {}),
          ...(event.totalTokens !== undefined ? { totalTokens: event.totalTokens } : {}),
        });
        params.onPartialUsage?.(observedEventUsage);
      },
    });

    try {
      let usage: AskRunResult["usage"];
      const ciState =
        params.ciState ??
        (await loadAskCiState(params.pool, params.owner, params.repo, params.headSha));
      const firstTurn = await session.send(buildAskUserContent({ ...params, ciState }), {
        maxToolRounds: MAX_ASK_TOOL_ROUNDS,
        phase: "ask",
        checkpointId: "ask:ask",
      });
      usage = mergeExactUsage(usage, firstTurn.usage);
      params.onPartialUsage?.(observedEventUsage ?? usage);
      let answer = { text: firstTurn.text.trim(), end: firstTurn.end };
      let finalizeRounds = 0;

      for (
        let round = 0;
        round < MAX_ASK_FINALIZE_ROUNDS && (!answer.text || answer.end === "output_limit");
        round++
      ) {
        finalizeRounds += 1;
        const finalizeTurn = await session.send(answer.text ? ASK_SHORTEN_NUDGE : ASK_RETRY_NUDGE, {
          phase: "ask",
          checkpointId: "ask:ask",
          maxToolRounds: 0,
        });
        usage = mergeExactUsage(usage, finalizeTurn.usage);
        params.onPartialUsage?.(observedEventUsage ?? usage);
        const text = finalizeTurn.text.trim();
        if (text) answer = { text, end: finalizeTurn.end };
      }

      const answerText = formatAskReply({
        question,
        answer: answer.text.length > 0 ? answer.text : ASK_FAILURE_MESSAGE,
        replyTarget,
        truncated: answer.text.length > 0 && answer.end === "output_limit",
      });
      logFeatureRunCompleted("ask_run_completed", {
        provider: cfg.models.provider,
        toolRounds: 1 + finalizeRounds,
        hasAnswer: answer.text.length > 0,
        answerEnd: answer.end,
        metaRefusal: false,
        rateLimitCircuitOpened: circuit.isOpen(),
      });
      return { answer: answerText, replied: true, ...(usage ? { usage } : {}) };
    } finally {
      await session.dispose();
    }
  });
}
