import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type { Config } from "../../settings/index.ts";
import type { AgentRunnerToolExecutor, AgentRunnerTurn } from "../providers.ts";
import { workspaceToolExecutionMode } from "../tools/workspaceToolset.ts";
import type { AgentLifecycleEvent } from "./agentEvents.ts";
import type { PromptCachePolicy } from "./promptCachePolicy.ts";

export type { AgentLifecycleEvent } from "./agentEvents.ts";
export type { PromptCachePolicy } from "./promptCachePolicy.ts";

export type AgentSessionRole =
  | "orchestrator"
  | "specialist"
  | "ask"
  | "description"
  | "verification"
  | "ci_summary";

export type ModelAssignment = {
  readonly provider: string;
  readonly model: string;
};

export type AgentSessionPhase =
  | "recon"
  | "specialist"
  | "judgment"
  | "synthesis"
  | "validation_repair"
  | "publish_recovery"
  | "ask"
  | "description"
  | "verification"
  | "ci_summary";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingPolicy = {
  readonly ceiling: ThinkingLevel;
  readonly levelForPhase: (phase: AgentSessionPhase) => ThinkingLevel;
};

export type CompactionPolicy = {
  readonly enabled: boolean;
};

export type ToolPolicy = Readonly<Record<string, never>>;

export function assertNoBuiltinToolsPolicy(policy: Record<string, unknown>): void {
  if ("allowBuiltin" in policy && policy.allowBuiltin !== false) {
    throw new Error("Builtin tools are forbidden in ToolPolicy");
  }
}

export type PiSessionSendOptions = {
  readonly traceValidationRepair?: boolean;
  readonly phase: AgentSessionPhase;
  readonly maxToolRounds?: number;
  readonly reservedTerminalTool?: string;
  readonly reservedTerminalAttempts?: number;
  readonly deadlineMs?: number;
  readonly wallClockTimeoutMs?: number;
  readonly checkpointId: string;
};

export type PiSessionCreateParams = {
  readonly traceRole?: "judge";
  readonly traceWorkItemId?: string;
  readonly installationId?: number;
  readonly role: AgentSessionRole;
  readonly specialistId?: string;
  readonly primary: ModelAssignment;
  readonly thinkingPolicy: ThinkingPolicy;
  readonly compactionPolicy: CompactionPolicy;
  readonly promptCachePolicy: PromptCachePolicy;
  readonly toolPolicy: ToolPolicy;
  readonly systemPrompt: string;
  readonly eventSink: (event: AgentLifecycleEvent) => void;
  readonly cfg: Config;
  readonly tools: readonly PiTool[];
  readonly executors: Record<string, AgentRunnerToolExecutor>;
  readonly refreshBeforeTool?: (toolName: string) => Promise<void>;
  readonly hostSignal?: AbortSignal;
};

export type PiSession = {
  readonly role: AgentSessionRole;
  readonly primary: ModelAssignment;
  readonly send: (prompt: string, opts: PiSessionSendOptions) => Promise<AgentRunnerTurn>;
  readonly abort: () => Promise<void>;
  readonly dispose: () => Promise<void>;
};

export const DEFAULT_THINKING_POLICY: ThinkingPolicy = {
  ceiling: "high",
  levelForPhase: (phase) => {
    switch (phase) {
      case "recon":
      case "specialist":
      case "judgment":
      case "ask":
        return "medium";
      case "synthesis":
      case "validation_repair":
      case "publish_recovery":
      case "description":
      case "verification":
      case "ci_summary":
        return "low";
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
    }
  },
};

export const DEFAULT_TOOL_POLICY: ToolPolicy = Object.freeze({});

export type ResolvedModelPolicy = {
  readonly orchestratorPrimary: ModelAssignment;
  readonly generalPrimary: ModelAssignment;
  readonly fallback: ModelAssignment | undefined;
};

export function resolveModelPolicy(cfg: Config): ResolvedModelPolicy {
  const generalPrimary: ModelAssignment = {
    provider: cfg.models.provider,
    model: cfg.models.model,
  };
  const orchestratorPrimary: ModelAssignment = {
    provider: cfg.models.orchestratorProvider || cfg.models.provider,
    model: cfg.models.orchestratorModel || cfg.models.model,
  };
  const fallbackProvider = cfg.models.fallbackProvider.trim();
  const fallbackModel = cfg.models.fallbackModel.trim();
  return {
    orchestratorPrimary,
    generalPrimary,
    fallback:
      fallbackProvider && fallbackModel
        ? { provider: fallbackProvider, model: fallbackModel }
        : undefined,
  };
}

export function modelAssignmentForRole(
  policy: ResolvedModelPolicy,
  role: AgentSessionRole,
): ModelAssignment {
  return role === "orchestrator" ? policy.orchestratorPrimary : policy.generalPrimary;
}

const THINKING_ORDER: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function thinkingLevelIndex(level: ThinkingLevel): number {
  const index = THINKING_ORDER.indexOf(level);
  return index < 0 ? 0 : index;
}

export function clampThinkingLevel(level: ThinkingLevel, ceiling: ThinkingLevel): ThinkingLevel {
  return THINKING_ORDER[Math.min(thinkingLevelIndex(level), thinkingLevelIndex(ceiling))] ?? "off";
}

export function clampToModelSupportedLevel(
  desired: ThinkingLevel,
  supported: readonly ThinkingLevel[],
): ThinkingLevel {
  if (supported.length === 0) return "off";
  const desiredIndex = thinkingLevelIndex(desired);
  let best: ThinkingLevel | undefined;
  let bestIndex = -1;
  for (const level of supported) {
    const index = thinkingLevelIndex(level);
    if (index <= desiredIndex && index >= bestIndex) {
      best = level;
      bestIndex = index;
    }
  }
  return (
    best ??
    [...supported].toSorted((a, b) => thinkingLevelIndex(a) - thinkingLevelIndex(b))[0] ??
    "off"
  );
}

export const ORCHESTRATOR_SESSION_PHASES: readonly AgentSessionPhase[] = [
  "recon",
  "judgment",
  "synthesis",
  "validation_repair",
  "publish_recovery",
];

export function resolveThinkingLevel(params: {
  readonly policy: ThinkingPolicy;
  readonly phase: AgentSessionPhase;
  readonly modelSupportedLevels?: readonly ThinkingLevel[];
  readonly holdAcrossPhases?: readonly AgentSessionPhase[];
}): ThinkingLevel {
  const phases = params.holdAcrossPhases?.includes(params.phase)
    ? params.holdAcrossPhases
    : [params.phase];
  const wanted = phases
    .map((phase) => params.policy.levelForPhase(phase))
    .reduce((highest, level) =>
      thinkingLevelIndex(level) > thinkingLevelIndex(highest) ? level : highest,
    );
  const desired = clampThinkingLevel(wanted, params.policy.ceiling);
  return params.modelSupportedLevels
    ? clampToModelSupportedLevel(desired, params.modelSupportedLevels)
    : desired;
}

export function thinkingPolicyFromCeiling(ceiling: ThinkingLevel): ThinkingPolicy {
  return { ceiling, levelForPhase: DEFAULT_THINKING_POLICY.levelForPhase };
}

const COMPACTION_ENABLED: Readonly<Record<AgentSessionRole, boolean>> = {
  orchestrator: false,
  specialist: false,
  ci_summary: false,
  ask: true,
  description: true,
  verification: true,
};

export function compactionPolicyForRole(role: AgentSessionRole): CompactionPolicy {
  return { enabled: COMPACTION_ENABLED[role] };
}

export const SEQUENTIAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "codemode",
  "submit_findings_report",
  "submit_specialist_brief",
  "publish_thread",
  "declare_duplicate",
  "publish_summary",
  "submitDescription",
  "submitVerification",
]);

export type ToolExecutionMode = "sequential" | "parallel";

export function toolExecutionMode(toolName: string): ToolExecutionMode | undefined {
  return (
    workspaceToolExecutionMode(toolName) ??
    (SEQUENTIAL_TOOL_NAMES.has(toolName) ? "sequential" : undefined)
  );
}
