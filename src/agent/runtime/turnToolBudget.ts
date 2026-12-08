import type { FinishTurn } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { PiSessionSendOptions } from "./types.ts";

type BudgetToolResult = Pick<ToolResultMessage, "toolName" | "isError">;
type TerminalState = "available" | "repair" | "submitted" | "exhausted";

export function createTurnToolBudget(
  opts: Pick<PiSessionSendOptions, "maxToolRounds" | "reservedTerminalTool">,
) {
  const { maxToolRounds: limit, reservedTerminalTool: terminal } = opts;
  let rounds = 0;
  let terminalState: TerminalState = "available";
  let reservedThisTurn = false;

  const investigationAvailable = () => limit == null || rounds < limit;
  const stopped = () =>
    limit != null && (terminal == null ? !investigationAvailable() : terminalState === "exhausted");

  function beforeToolCall(toolName: string) {
    if (limit == null) return undefined;
    if (terminal != null && toolName === terminal) {
      if (terminalState === "submitted" || reservedThisTurn) {
        return { block: true, reason: `Reserved terminal ${terminal} already used this turn.` };
      }
      if (terminalState === "exhausted") {
        return { block: true, reason: `Reserved terminal ${terminal} attempt budget exhausted.` };
      }
      reservedThisTurn = true;
      return undefined;
    }
    if (terminalState === "submitted" || stopped()) {
      return { block: true, reason: "Tool budget exhausted." };
    }
    if (!investigationAvailable()) {
      return { block: true, reason: `Tool budget exhausted: only ${terminal} is allowed.` };
    }
    return undefined;
  }

  function settle(toolResults: readonly BudgetToolResult[]) {
    if (limit == null) return { rounds, terminalState };
    if (terminal == null) {
      return {
        rounds: rounds + Number(toolResults.length > 0 && investigationAvailable()),
        terminalState,
      };
    }
    const terminalAttempts = toolResults.filter((result) => result.toolName === terminal);
    let nextTerminalState = terminalState;
    if (
      terminalAttempts.length > 0 &&
      (terminalState === "available" || terminalState === "repair")
    ) {
      nextTerminalState = terminalAttempts.some((result) => !result.isError)
        ? "submitted"
        : terminalState === "available"
          ? "repair"
          : "exhausted";
    }
    const investigated =
      investigationAvailable() &&
      terminalState !== "submitted" &&
      terminalState !== "exhausted" &&
      toolResults.some((result) => result.toolName !== terminal);
    return { rounds: rounds + Number(investigated), terminalState: nextTerminalState };
  }

  const finishTurn: FinishTurn = ({ toolResults }) => {
    if (limit == null || toolResults.length === 0) return undefined;
    const next = settle(toolResults);
    const end =
      next.terminalState === "submitted" ||
      next.terminalState === "exhausted" ||
      (terminal == null && next.rounds >= limit);
    return end ? { action: "end" } : undefined;
  };

  function observeTurn(toolResults: readonly BudgetToolResult[]) {
    ({ rounds, terminalState } = settle(toolResults));
    reservedThisTurn = false;
  }

  return {
    finishTurn,
    beforeToolCall,
    observeTurn,
    get terminalOnly() {
      return terminal != null && !investigationAvailable();
    },
    get stopped() {
      return stopped();
    },
  };
}
