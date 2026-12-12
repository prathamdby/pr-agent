import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import {
  createRateLimitCircuit,
  ESSENTIAL_GITHUB_TOOL_NAMES,
  RATE_LIMIT_CIRCUIT_THRESHOLD,
  runWithRateLimitCircuit,
  shouldShortCircuitGithubTool,
} from "../../src/github/rateLimitCircuit.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/rate_limit_circuit.spock");

type RateLimitOp =
  | { readonly kind: "tick" }
  | { readonly kind: "record_success" }
  | { readonly kind: "record_failure" }
  | { readonly kind: "hydrate"; readonly delta: number }
  | {
      readonly kind: "invoke";
      readonly tool: "NonEssentialGithub" | "EssentialGithub" | "LocalWorkspace";
    };

const opGen = gen.oneOf(
  gen.record({ kind: gen.constant("tick") }),
  gen.record({ kind: gen.constant("record_success") }),
  gen.record({ kind: gen.constant("record_failure") }),
  gen.record({ kind: gen.constant("hydrate"), delta: gen.int({ min: 0, max: 3 }) }),
  gen.record({
    kind: gen.constant("invoke"),
    tool: gen.constantFrom("NonEssentialGithub", "EssentialGithub", "LocalWorkspace"),
  }),
);

function toolNameFor(tool: "NonEssentialGithub" | "EssentialGithub" | "LocalWorkspace"): string {
  switch (tool) {
    case "NonEssentialGithub":
      return "searchCode";
    case "EssentialGithub":
      return [...ESSENTIAL_GITHUB_TOOL_NAMES][0] ?? "publish_summary";
    case "LocalWorkspace":
      return "readWorkspaceFile";
    default: {
      const _exhaustive: never = tool;
      return _exhaustive;
    }
  }
}

export const rateLimitCircuitTarget: FuzzTarget = {
  name: "rate-limit-circuit",
  spec: "spec/rate_limit_circuit.spock",
  description:
    "Fuzzes createRateLimitCircuit and tool short-circuiting against rate_limit_circuit.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(opGen, { minLength: 1, maxLength: 14 }), (ops: RateLimitOp[]) => {
      let nowTick = 0;
      const tickMs = 60_000;
      let sharedOpenUntilTick = 0;
      let localOpened = false;
      let essentialBlocked = false;
      let openUntilTick = 0;

      const circuit = createRateLimitCircuit({
        installationId: 42,
        threshold: RATE_LIMIT_CIRCUIT_THRESHOLD,
        now: () => nowTick * tickMs,
        onOpened: () => {
          localOpened = true;
          sharedOpenUntilTick = Math.max(sharedOpenUntilTick, Math.min(4, nowTick + 2));
        },
      });

      const observeMode = (): "Closed" | "OpenLocal" | "OpenShared" => {
        if (!circuit.isOpen()) return "Closed";
        return openUntilTick === 0 && localOpened ? "OpenLocal" : "OpenShared";
      };

      const snapshot = () => {
        const isOpen = circuit.isOpen();
        if (!isOpen) openUntilTick = 0;
        return {
          now: nowTick,
          mode: observeMode(),
          consecutive: circuit.consecutiveFailures(),
          open_until: isOpen ? openUntilTick : 0,
          shared_open_until: sharedOpenUntilTick,
          local_ever_opened: localOpened,
          essential_blocked: essentialBlocked,
        };
      };

      const trace = createSpockTrace().init(snapshot());

      for (const op of ops) {
        switch (op.kind) {
          case "tick": {
            if (nowTick >= 4) continue;
            nowTick += 1;
            const isOpen = circuit.isOpen();
            if (localOpened) {
              assert.equal(
                isOpen,
                true,
                `locally opened circuit unexpectedly closed at tick=${nowTick}`,
              );
            }
            trace.step(snapshot(), "tick", []);
            break;
          }
          case "record_success": {
            circuit.recordSuccess();
            trace.step(snapshot(), "record_success", []);
            break;
          }
          case "record_failure": {
            const opened = circuit.recordFailure("primary");
            if (opened) openUntilTick = 0;
            trace.step(snapshot(), "record_failure", []);
            break;
          }
          case "hydrate": {
            const targetTick = Math.min(4, nowTick + op.delta);
            const wasOpen = circuit.isOpen();
            const prevOpenUntil = openUntilTick;
            circuit.hydrateOpenFromShared("primary", new Date(targetTick * tickMs));
            if (targetTick > nowTick) {
              if (wasOpen && localOpened && prevOpenUntil === 0) {
                const probeTime = targetTick;
                const savedTick = nowTick;
                nowTick = probeTime;
                const stillOpenAfterTarget = circuit.isOpen();
                nowTick = savedTick;
                assert.equal(
                  stillOpenAfterTarget,
                  true,
                  `hydrateOpenFromShared(${targetTick}) overwrote local-open circuit so it closes at tick=${probeTime}`,
                );
              }
              if (wasOpen && prevOpenUntil > targetTick) {
                const probeTime = targetTick;
                const savedTick = nowTick;
                nowTick = probeTime;
                const stillOpenAtEarlierTarget = circuit.isOpen();
                nowTick = savedTick;
                assert.equal(
                  stillOpenAtEarlierTarget,
                  true,
                  `hydrateOpenFromShared(${targetTick}) shrank cooldown from ${prevOpenUntil} so circuit closed early at tick=${probeTime}`,
                );
              }
              if (!localOpened) {
                openUntilTick = Math.max(openUntilTick, targetTick);
              }
            }
            trace.step(snapshot(), "hydrate_from_shared", [targetTick]);
            break;
          }
          case "invoke": {
            const blocked = runWithRateLimitCircuit(circuit, () =>
              shouldShortCircuitGithubTool(toolNameFor(op.tool)),
            );
            if (op.tool === "EssentialGithub" && blocked) essentialBlocked = true;
            if (op.tool === "LocalWorkspace") {
              assert.equal(blocked, false, "local workspace tool must never short-circuit");
            }
            if (op.tool === "NonEssentialGithub") {
              assert.equal(blocked, circuit.isOpen());
            }
            trace.step(snapshot(), "invoke_tool", [op.tool]);
            break;
          }
        }
      }

      assertConformsSync(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "rate-limit-circuit-conformance",
      testCommand: "npm run fuzz -- rate-limit-circuit",
    });
  },
};
