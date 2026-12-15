import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const GATE_BASE = {
  CHANGES_RESULT: "success",
  CHECK_RESULT: "success",
  COMMIT_MESSAGES_RESULT: "success",
  INTEGRATION_RESULT: "skipped",
  DOCKER_RESULT: "skipped",
  SITE_RESULT: "skipped",
  BACKEND_SELECTED: "false",
  SITE_SELECTED: "false",
};

function gateExit(overrides: Partial<typeof GATE_BASE>): number {
  try {
    execFileSync("bash", ["scripts/ci-gate.sh"], {
      cwd: process.cwd(),
      env: { ...process.env, ...GATE_BASE, ...overrides },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return 0;
  } catch (error) {
    const status = (error as { status?: number }).status;
    return typeof status === "number" ? status : 1;
  }
}

describe("feature map", () => {
  it("matches the generator output (do not hand-edit docs/feature-map.md)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "feature-map-"));
    const out = path.join(tmp, "feature-map.md");
    execFileSync(process.execPath, ["scripts/gen-feature-map.mjs", out], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    execFileSync(path.join(process.cwd(), "node_modules", ".bin", "oxfmt"), [out], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    const expected = fs.readFileSync(path.join(process.cwd(), "docs", "feature-map.md"), "utf8");
    const actual = fs.readFileSync(out, "utf8");
    expect(actual).toBe(expected);

    const dataRows = actual
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .slice(2)
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim()),
      );
    expect(dataRows.length).toBeGreaterThanOrEqual(5);
    const workTypes = new Set(dataRows.map((cells) => cells[0]));
    for (const workType of ["review", "ask", "description", "triage", "verification"]) {
      expect(workTypes.has(workType), `missing work type ${workType} in docs/feature-map.md`).toBe(
        true,
      );
    }
    for (const [workType, queue, executor, lease] of dataRows) {
      expect(queue, `unresolved queue constant for ${workType}`).toMatch(/^agent-work-[a-z-]+$/);
      expect(executor, `unresolved executor for ${workType}`).not.toContain("(unknown)");
      expect(["leased", "unleased"]).toContain(lease);
    }
  });

  it("keeps generated protocol statecharts synced with spec/*.spock", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statecharts-"));
    const out = path.join(tmp, "statecharts.md");
    execFileSync(process.execPath, ["scripts/spock/render-statecharts.mjs", out], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    const expected = fs.readFileSync(path.join(process.cwd(), "docs", "statecharts.md"), "utf8");
    const actual = fs.readFileSync(out, "utf8");
    expect(actual).toBe(expected);
    expect(actual).toContain("```mermaid\nstateDiagram-v2");
    expect(actual).toContain("Awaiting --> Approved: slash_review");
    expect(actual).toContain("Pending --> AskedQuestion: submit_new");
    expect(actual).toContain("Pending --> PostThread: submit_new");
    expect(actual).toContain("Pending --> ReopenThread: submit_continues");
    expect(actual).toContain("AskedQuestion --> SummaryOnlyUnanswered: submit_new");
    expect(actual).toContain("AskedQuestion --> PostThread: submit_distinct");
    expect(actual).not.toContain("Pending --> SummaryOnlyUnanswered: submit_new");
    expect(actual).not.toContain("AskedQuestion --> AskedQuestion: submit_new");
    expect(actual).not.toContain("AskedQuestion --> PostThread: submit_new");
    expect(actual).not.toContain("AskedQuestion --> SummaryOnlyIncomplete: submit_new");
    expect(actual).not.toContain("AskedQuestion --> Rejected: submit_distinct");
    expect(actual).not.toContain("AskedQuestion --> SummaryOnlyIncomplete: submit_distinct");
    expect(actual).not.toContain("AskedQuestion --> Rejected: submit_continues");
    expect(actual).not.toContain("AskedQuestion --> SummaryOnlyIncomplete: submit_continues");
    expect(actual).not.toContain("OutcomeUnknown --> Pending: start_mutation");
  });

  it("extracts only reachable finding_lifecycle transitions independently of docs/statecharts.md", () => {
    const raw = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { STATECHART_SPECS, extractStatechart } from "./scripts/spock/render-statecharts.mjs"; const meta = STATECHART_SPECS.find((s) => s.spec === "spec/finding_lifecycle.spock"); console.log(JSON.stringify(extractStatechart(meta).edges));',
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    );
    const edges = (JSON.parse(raw) as Array<{ from: string; to: string; action: string }>).map(
      (e) => `${e.from} --> ${e.to}: ${e.action}`,
    );
    expect(edges).toContain("Pending --> AskedQuestion: submit_new");
    expect(edges).toContain("Pending --> PostThread: submit_new");
    expect(edges).toContain("AskedQuestion --> SummaryOnlyUnanswered: submit_new");
    expect(edges).toContain("AskedQuestion --> PostThread: submit_distinct");
    expect(edges).not.toContain("AskedQuestion --> PostThread: submit_new");
    expect(edges).not.toContain("Pending --> SummaryOnlyUnanswered: submit_new");
    expect(edges).not.toContain("AskedQuestion --> AskedQuestion: submit_new");
    expect(edges).not.toContain("AskedQuestion --> SummaryOnlyIncomplete: submit_new");
    expect(edges).not.toContain("AskedQuestion --> Rejected: submit_distinct");
    expect(edges).not.toContain("AskedQuestion --> SummaryOnlyIncomplete: submit_distinct");
    expect(edges).not.toContain("AskedQuestion --> Rejected: submit_continues");
    expect(edges).not.toContain("AskedQuestion --> SummaryOnlyIncomplete: submit_continues");
  });

  it("produces a structured SDLC meta-loop audit report", () => {
    const raw = execFileSync(
      process.execPath,
      ["scripts/audit-sdlc-loop.mjs", "--days", "30", "--json"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );
    const report = JSON.parse(raw) as {
      windowDays: number;
      hotspots: {
        totalFixCommits: number;
        subsystems: Array<{ subsystem: string; fuzzTargets: string[] }>;
      };
      guardAllowlists: unknown[];
      baselines: unknown[];
      policyRules: Array<{ file: string; hasGuardRef: boolean }>;
      actions: Array<{ kind: string; target: string }>;
    };
    expect(report.windowDays).toBe(30);
    expect(typeof report.hotspots.totalFixCommits).toBe("number");
    expect(Array.isArray(report.hotspots.subsystems)).toBe(true);
    expect(report.guardAllowlists.length).toBeGreaterThan(0);
    expect(Array.isArray(report.baselines)).toBe(true);
    expect(Array.isArray(report.policyRules)).toBe(true);
    expect(Array.isArray(report.actions)).toBe(true);

    const settingsSub = report.hotspots.subsystems.find((s) => s.subsystem === "src/settings");
    if (settingsSub) {
      expect(settingsSub.fuzzTargets).not.toContain("fuzz/targets/viewCache.ts");
    }
    const errorsSub = report.hotspots.subsystems.find((s) => s.subsystem === "src/errors");
    if (errorsSub) {
      expect(errorsSub.fuzzTargets).not.toContain("fuzz/targets/operationIntent.ts");
    }

    const actionTargets = new Set(report.actions.map((a) => a.target));
    for (const rule of report.policyRules) {
      expect(actionTargets.has(rule.file)).toBe(true);
    }

    const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-audit-git-"));
    try {
      execFileSync("git", ["init"], { cwd: tmpGit, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpGit });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpGit });
      fs.mkdirSync(path.join(tmpGit, "src", "solo"), { recursive: true });
      fs.writeFileSync(path.join(tmpGit, "src", "solo", "one.ts"), "export const x = 1;\n");
      execFileSync("git", ["add", "."], { cwd: tmpGit });
      execFileSync("git", ["commit", "-m", "fix: handle single-file hotspot"], {
        cwd: tmpGit,
        stdio: "ignore",
      });
      const soloRaw = execFileSync(
        process.execPath,
        ["scripts/audit-sdlc-loop.mjs", "--root", tmpGit, "--days", "30", "--json"],
        { cwd: process.cwd(), encoding: "utf8" },
      );
      const soloReport = JSON.parse(soloRaw) as {
        hotspots: {
          totalFixCommits: number;
          subsystems: Array<{ subsystem: string; fixCommits: number }>;
        };
      };
      expect(soloReport.hotspots.totalFixCommits).toBe(1);
      expect(soloReport.hotspots.subsystems).toEqual([
        expect.objectContaining({ subsystem: "src/solo", fixCommits: 1 }),
      ]);
    } finally {
      fs.rmSync(tmpGit, { recursive: true, force: true });
    }

    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-audit-nogit-"));
    try {
      expect(() =>
        execFileSync(
          process.execPath,
          ["scripts/audit-sdlc-loop.mjs", "--root", nonGit, "--days", "30", "--json"],
          { cwd: process.cwd(), stdio: "pipe" },
        ),
      ).toThrow();
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  });
});

describe("ci gate", () => {
  it.each(["skipped", "cancelled", "failure"] as const)(
    "rejects check=%s when no downstream job is selected",
    (check) => {
      expect(
        gateExit({
          CHECK_RESULT: check,
          BACKEND_SELECTED: "false",
          SITE_SELECTED: "false",
          INTEGRATION_RESULT: "skipped",
          DOCKER_RESULT: "skipped",
          SITE_RESULT: "skipped",
        }),
      ).toBe(1);
    },
  );

  it("accepts a successful check when unselected jobs are skipped", () => {
    expect(gateExit({})).toBe(0);
  });

  it.each(["integration", "docker", "site"] as const)(
    "require_selected covers %s for selected and unselected results",
    (job) => {
      const results = ["success", "skipped", "failure", "cancelled"] as const;
      for (const selected of ["true", "false"] as const) {
        for (const result of results) {
          const overrides: Partial<typeof GATE_BASE> = {
            BACKEND_SELECTED: job === "site" ? "false" : selected,
            SITE_SELECTED: job === "site" ? selected : "false",
            INTEGRATION_RESULT: job === "integration" ? result : "success",
            DOCKER_RESULT: job === "docker" ? result : "success",
            SITE_RESULT: job === "site" ? result : "skipped",
          };
          const expected =
            selected === "true"
              ? result === "success"
                ? 0
                : 1
              : result === "success" || result === "skipped"
                ? 0
                : 1;
          expect(gateExit(overrides), `${job} selected=${selected} result=${result}`).toBe(
            expected,
          );
        }
      }
    },
  );
});
