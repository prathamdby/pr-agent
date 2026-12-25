import { describe, expect, it, vi } from "vitest";
import { validateToolArguments, type Tool as PiTool, type ToolCall } from "@earendil-works/pi-ai";
import { toCoreTools } from "../src/agent/runtime/piSession.ts";
import * as evlog from "../src/evlog.ts";
import { AppError } from "../src/errors/appError.ts";
import {
  SPECIALIST_IDS,
  createOrchestratorPhaseRef,
} from "../src/review/orchestrator/orchestratorTypes.ts";
import {
  SUBMIT_FINDINGS_REPORT_NAME,
  buildSpecialistBriefTool,
  buildSpecialistSessionTools,
  buildSubmitFindingsReportPiTool,
} from "../src/review/orchestrator/orchestratorTools.ts";

function specialistToolDefinitionsJson(piTools: readonly PiTool[]): string {
  return JSON.stringify(
    piTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  );
}

describe("specialistTools", () => {
  it("builds identical tool definition JSON for every specialist id", () => {
    const workspacePiTools: PiTool[] = [
      {
        name: "readWorkspaceFile",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
      {
        name: "noteTool",
        description: "Note a fact",
        parameters: { type: "object", properties: { query: { type: "string" } } },
      },
    ];
    const workspaceTools = {
      piTools: workspacePiTools,
      executors: {
        readWorkspaceFile: async () => ({}),
        noteTool: async () => ({ notes: [] }),
      },
    };

    const payloads = SPECIALIST_IDS.map((specialist) => {
      const submit = {
        piTool: buildSubmitFindingsReportPiTool(),
        executor: async () => ({ accepted: true, specialist }),
      };
      const tools = buildSpecialistSessionTools(workspaceTools, submit);
      return {
        specialist,
        toolJson: specialistToolDefinitionsJson(tools.piTools),
        toolNames: tools.piTools.map((tool) => tool.name),
      };
    });

    for (const row of payloads) {
      expect(row.toolNames.at(-1)).toBe(SUBMIT_FINDINGS_REPORT_NAME);
      expect(row.toolJson).toBe(payloads[0]?.toolJson);
    }
  });

  it("throws AppError when the submit tool name mismatches", () => {
    expect(() =>
      buildSpecialistSessionTools(
        { piTools: [], executors: {} },
        {
          piTool: {
            name: "wrong_tool",
            description: "x",
            parameters: { type: "object", properties: {} },
          },
          executor: async () => ({}),
        },
      ),
    ).toThrow(AppError);
    try {
      buildSpecialistSessionTools(
        { piTools: [], executors: {} },
        {
          piTool: {
            name: "wrong_tool",
            description: "x",
            parameters: { type: "object", properties: {} },
          },
          executor: async () => ({}),
        },
      );
    } catch (error) {
      expect(error).toMatchObject({
        code: "review.submit_tool_mismatch",
        context: { expected: SUBMIT_FINDINGS_REPORT_NAME, got: "wrong_tool" },
      });
    }
  });
});

const finding = {
  suggestedSeverity: "P2",
  file: "src/example.ts",
  startLine: 7,
  endLine: 7,
  title: "Handle the missing value",
  detail:
    "When input.value is missing, the changed branch dereferences it and throws instead of returning null.",
  fixPrompt: "Guard the missing value before dereferencing it.",
};

const brief = {
  prIntent: "Route reviews through one orchestrator.",
  architectureNotes: "The orchestrator owns recon and synthesis.",
  riskAreas: [
    {
      area: "Incremental publishing",
      files: ["src/review/orchestrator/orchestratorRun.ts"],
      reason: "Published thread batches must survive retries.",
    },
  ],
  fileMap: "src/review/orchestrator: orchestration and specialist handoff",
  specialistFocus: {
    correctness: "Trace state transitions and failure paths.",
    security: "Inspect trust boundaries and credential handling.",
    quality: "Check module ownership and reader load.",
    tests: "Find missing regression and integration coverage.",
  },
};

function prepare(tool: PiTool, args: Record<string, unknown>): ToolCall["arguments"] {
  const [coreTool] = toCoreTools(
    [tool],
    { [tool.name]: async () => ({ accepted: true }) },
    undefined,
  );
  return coreTool!.prepareArguments!(args) as ToolCall["arguments"];
}

function validate(tool: PiTool, args: ToolCall["arguments"]) {
  return validateToolArguments(tool, {
    type: "toolCall",
    id: "call-1",
    name: tool.name,
    arguments: args,
  });
}

describe("toCoreTools prepareArguments", () => {
  const reportTool = buildSubmitFindingsReportPiTool();
  const briefTool = buildSpecialistBriefTool(createOrchestratorPhaseRef("recon")).piTool;

  it("accepts a stringified findings array on submit_findings_report", () => {
    const args = { status: "findings", findings: JSON.stringify([finding]) };
    const validated = validate(reportTool, prepare(reportTool, args));
    expect(validated).toEqual({ status: "findings", findings: [finding] });
  });

  it("still rejects a malformed findings string", () => {
    const args = { status: "findings", findings: '[{"file":' };
    const prepared = prepare(reportTool, args);
    expect(prepared).toBe(args);
    expect(() => validate(reportTool, prepared)).toThrow(/findings/);
  });

  it("leaves a stringified object unchanged where an array is declared", () => {
    const args = { status: "findings", findings: JSON.stringify(finding) };
    const prepared = prepare(reportTool, args);
    expect(prepared).toBe(args);
    expect(() => validate(reportTool, prepared)).toThrow(/findings/);
  });

  it("accepts stringified riskAreas and specialistFocus on submit_specialist_brief", () => {
    const args = {
      ...brief,
      riskAreas: JSON.stringify(brief.riskAreas),
      specialistFocus: JSON.stringify(brief.specialistFocus),
    };
    const validated = validate(briefTool, prepare(briefTool, args));
    expect(validated).toEqual(brief);
  });

  it("still rejects malformed riskAreas and specialistFocus strings", () => {
    const badAreas = { ...brief, riskAreas: "not json" };
    expect(() => validate(briefTool, prepare(briefTool, badAreas))).toThrow(/riskAreas/);
    const badFocus = { ...brief, specialistFocus: "[]" };
    expect(() => validate(briefTool, prepare(briefTool, badFocus))).toThrow(/specialistFocus/);
  });

  it("does not parse strings for parameters declared as strings", () => {
    const args = { status: "findings", findings: [finding], notes: '{"keep":"string"}' };
    const prepared = prepare(reportTool, args);
    expect(prepared).toBe(args);
    expect(validate(reportTool, prepared).notes).toBe('{"keep":"string"}');
  });

  it("returns valid arguments untouched", () => {
    const args = { status: "findings", findings: [finding] };
    expect(prepare(reportTool, args)).toBe(args);
  });

  it("records prepare-stage repairs with their tool and repair kinds", () => {
    const logInfo = vi.spyOn(evlog, "logInfo").mockImplementation(() => undefined);
    try {
      prepare(reportTool, { status: "findings", findings: JSON.stringify([finding]) });
      expect(logInfo).toHaveBeenCalledWith("tool_input_repaired", {
        tool: "submit_findings_report",
        repairs: ["stringified_json_array"],
      });
      prepare(briefTool, { ...brief, specialistFocus: JSON.stringify(brief.specialistFocus) });
      expect(logInfo).toHaveBeenCalledWith("tool_input_repaired", {
        tool: "submit_specialist_brief",
        repairs: ["stringified_json_object"],
      });
    } finally {
      logInfo.mockRestore();
    }
  });
});
