import type { AgentSessionPhase } from "../../agent/runtime/types.ts";

export const ORCHESTRATOR_PHASE_TOOLS = [
  "submit_specialist_brief",
  "publish_thread",
  "declare_duplicate",
  "publish_summary",
] as const;

export type OrchestratorPhaseTool = (typeof ORCHESTRATOR_PHASE_TOOLS)[number];

export const WRONG_PHASE_TOOL_CODE = "review.tool_wrong_phase" as const;

const ALLOWED_BY_PHASE: Readonly<
  Partial<Record<AgentSessionPhase, ReadonlySet<OrchestratorPhaseTool>>>
> = {
  recon: new Set(["submit_specialist_brief"]),
  judgment: new Set(["publish_thread", "declare_duplicate"]),
  synthesis: new Set(["publish_summary"]),
  validation_repair: new Set(["publish_summary"]),
  publish_recovery: new Set(["publish_summary"]),
};

export type PhaseToolGateResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: typeof WRONG_PHASE_TOOL_CODE;
      readonly toolName: OrchestratorPhaseTool;
      readonly phase: AgentSessionPhase;
      readonly allowed: readonly OrchestratorPhaseTool[];
      readonly error: string;
    };

export type OrchestratorPhaseRef = {
  current: AgentSessionPhase;
};

export function createOrchestratorPhaseRef(initial: AgentSessionPhase = "recon") {
  return ((pinnedReturn: OrchestratorPhaseRef) => pinnedReturn)({ current: initial });
}

function phaseToolName(toolName: string) {
  for (const name of ORCHESTRATOR_PHASE_TOOLS) {
    if (name === toolName) return ((pinnedReturn: OrchestratorPhaseTool) => pinnedReturn)(name);
  }
  return ((pinnedReturn: OrchestratorPhaseTool | undefined) => pinnedReturn)(undefined);
}

function wrongPhaseBody(
  toolName: string,
  gate: {
    readonly code: typeof WRONG_PHASE_TOOL_CODE;
    readonly phase: AgentSessionPhase;
    readonly allowed: readonly OrchestratorPhaseTool[];
    readonly error: string;
  },
) {
  if (toolName === "submit_specialist_brief") {
    return {
      accepted: false as const,
      code: gate.code,
      phase: gate.phase,
      allowed: gate.allowed,
      error: gate.error,
    };
  }
  if (toolName === "publish_thread" || toolName === "declare_duplicate") {
    return {
      kind: "wrong_phase" as const,
      code: gate.code,
      phase: gate.phase,
      allowed: gate.allowed,
      error: gate.error,
    };
  }
  return {
    ok: false as const,
    code: gate.code,
    phase: gate.phase,
    allowed: gate.allowed,
    error: gate.error,
  };
}

export function wrongPhaseExecutor(phaseRef: OrchestratorPhaseRef, toolName: string) {
  return async (_args: Record<string, unknown>) => {
    const phaseTool = phaseToolName(toolName);
    const gate =
      phaseTool == null
        ? {
            ok: false as const,
            code: WRONG_PHASE_TOOL_CODE,
            phase: phaseRef.current,
            allowed: [] as readonly OrchestratorPhaseTool[],
            error: `Tool ${toolName} is not allowed during phase ${phaseRef.current}. Allowed: (none).`,
          }
        : assertPhaseToolAllowed(phaseRef.current, phaseTool);
    if (!gate.ok) return wrongPhaseBody(toolName, gate);
    return wrongPhaseBody(toolName, {
      code: WRONG_PHASE_TOOL_CODE,
      phase: phaseRef.current,
      allowed: [],
      error: `Tool ${toolName} is not executed on this session.`,
    });
  };
}

export function assertPhaseToolAllowed(phase: AgentSessionPhase, toolName: OrchestratorPhaseTool) {
  const allowed = ALLOWED_BY_PHASE[phase];
  if (allowed?.has(toolName))
    return ((pinnedReturn: PhaseToolGateResult) => pinnedReturn)({ ok: true });
  const allowedList = allowed ? [...allowed] : [];
  return ((pinnedReturn: PhaseToolGateResult) => pinnedReturn)({
    ok: false,
    code: WRONG_PHASE_TOOL_CODE,
    toolName,
    phase,
    allowed: allowedList,
    error: `Tool ${toolName} is not allowed during phase ${phase}. Allowed: ${
      allowedList.length > 0 ? allowedList.join(", ") : "(none)"
    }.`,
  });
}
