import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const RELEASE_SCRIPT = path.join(process.cwd(), "scripts", "release.mjs");
const releaseFns = (await import(pathToFileURL(RELEASE_SCRIPT).href)) as unknown as Record<
  string,
  (...args: unknown[]) => unknown
>;

type GateStep = {
  uses?: string;
  run?: string;
};

type GateJob = {
  steps?: GateStep[];
};

type CiWorkflow = {
  jobs?: Record<string, GateJob | undefined>;
};

const CI_WORKFLOW_PATH = path.join(process.cwd(), ".github", "workflows", "ci.yml");
const CI_WORKFLOW = parseYaml(fs.readFileSync(CI_WORKFLOW_PATH, "utf8")) as CiWorkflow;
const GATE_JOB = CI_WORKFLOW.jobs?.gate;
const GATE_SCRIPT = GATE_JOB?.steps?.find((step) => typeof step.run === "string")?.run ?? "";

const GATE_BASE = {
  CHANGES_RESULT: "success",
  CHECK_RESULT: "success",
  UNIT_RESULT: "success",
  COMMIT_MESSAGES_RESULT: "success",
  INTEGRATION_RESULT: "skipped",
  DOCKER_RESULT: "skipped",
  SITE_RESULT: "skipped",
  BACKEND_SELECTED: "false",
  SITE_SELECTED: "false",
};

function gateExit(overrides: Partial<typeof GATE_BASE>): number {
  try {
    execFileSync("bash", ["-c", GATE_SCRIPT], {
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
    for (const workType of ["review", "ask", "description", "verification"]) {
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
  it("inlines the gate script with no checkout and no ci-gate.sh reference", () => {
    expect(GATE_JOB).toBeDefined();
    const steps = GATE_JOB?.steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.some((step) => step.uses?.startsWith("actions/checkout"))).toBe(false);
    expect(GATE_SCRIPT.length).toBeGreaterThan(0);
    expect(GATE_SCRIPT).not.toContain("ci-gate.sh");
    expect(JSON.stringify(GATE_JOB)).not.toContain("ci-gate.sh");
  });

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

  it.each(["skipped", "cancelled", "failure"] as const)(
    "rejects unit=%s when no downstream job is selected",
    (unit) => {
      expect(
        gateExit({
          UNIT_RESULT: unit,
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

type ReleaseFixtureRepo = {
  dir: string;
  anchorSha: string;
  commitFiles: (files: Record<string, string | null>, subject: string, body?: string) => string;
  git: (args: string[], cwd?: string) => string;
  cleanup: () => void;
};

const COMMIT_CHECKER_SCRIPT = path.join(process.cwd(), "scripts", "check-commit-messages.mjs");

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Maintainer",
      GIT_AUTHOR_EMAIL: "maintainer@example.com",
      GIT_COMMITTER_NAME: "Test Maintainer",
      GIT_COMMITTER_EMAIL: "maintainer@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeBasePackageJson(version = "0.1.0"): string {
  return `${JSON.stringify(
    {
      name: "pr-agent",
      version,
      private: true,
      workspaces: ["site"],
      type: "module",
      scripts: { check: "echo ok" },
      dependencies: { evlog: "2.28.1", pg: "^8.23.0" },
      devDependencies: { vitest: "^4.1.11" },
      overrides: { undici: "6.24.0" },
    },
    null,
    2,
  )}\n`;
}

function makeBaseLockfile(version = "0.1.0", siteDepVersion = "1.0.0"): string {
  return `${JSON.stringify(
    {
      name: "pr-agent",
      version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: "pr-agent",
          version,
          workspaces: ["site"],
          dependencies: { evlog: "2.28.1", pg: "^8.23.0" },
          devDependencies: { vitest: "^4.1.11" },
        },
        site: {
          name: "pr-agent-landing",
          version: "0.0.1",
          dependencies: { "site-only-ui": siteDepVersion },
        },
        "node_modules/pr-agent-landing": {
          resolved: "site",
          link: true,
        },
        "node_modules/evlog": {
          version: "2.28.1",
          resolved: "https://registry.npmjs.org/evlog/-/evlog-2.28.1.tgz",
        },
        "node_modules/pg": {
          version: "8.23.0",
          resolved: "https://registry.npmjs.org/pg/-/pg-8.23.0.tgz",
          dependencies: { "pg-pool": "3.10.0" },
        },
        "node_modules/pg-pool": {
          version: "3.10.0",
          resolved: "https://registry.npmjs.org/pg-pool/-/pg-pool-3.10.0.tgz",
        },
        "node_modules/vitest": {
          version: "4.1.11",
          dev: true,
        },
        "node_modules/site-only-ui": {
          version: siteDepVersion,
          resolved: `https://registry.npmjs.org/site-only-ui/-/site-only-ui-${siteDepVersion}.tgz`,
        },
      },
    },
    null,
    2,
  )}\n`;
}

function makeBaseChangelog(anchorSha: string): string {
  return [
    "# Changelog",
    "",
    "All notable changes to PR Agent are documented in this file.",
    "",
    "## [Unreleased]",
    "",
    `[Unreleased]: https://github.com/prathamdby/pr-agent/compare/${anchorSha}...main`,
    "",
  ].join("\n");
}

function createReleaseFixture(options?: {
  version?: string;
  withPreAnchor?: boolean;
}): ReleaseFixtureRepo {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-release-"));
  const version = options?.version ?? "0.1.0";
  runGit(dir, ["init", "-b", "main"]);

  const writeFiles = (files: Record<string, string | null>) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      if (content === null) {
        fs.rmSync(abs, { force: true });
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      }
    }
  };

  const commitFiles = (
    files: Record<string, string | null>,
    subject: string,
    body?: string,
  ): string => {
    writeFiles(files);
    runGit(dir, ["add", "-A"]);
    const args = ["commit", "-m", subject];
    if (body !== undefined && body.length > 0) {
      args.push("-m", body);
    }
    runGit(dir, args);
    return runGit(dir, ["rev-parse", "HEAD"]);
  };

  if (options?.withPreAnchor) {
    commitFiles(
      {
        "src/legacy.ts": "export const legacy = true;\n",
      },
      "feat: ship legacy feature before anchor",
    );
  }

  const anchorSha = commitFiles(
    {
      "package.json": makeBasePackageJson(version),
      "package-lock.json": makeBaseLockfile(version),
      "site/package.json": `${JSON.stringify({ name: "pr-agent-landing", version: "0.0.1", dependencies: { "site-only-ui": "1.0.0" } }, null, 2)}\n`,
      "src/index.ts": "export const ok = true;\n",
      "migrations/001_init.sql": "CREATE TABLE t1 (id int);\n",
      "README.md": "# PR Agent\n",
      "docs/operations.md": "# Operations\n",
    },
    "chore: seed baseline",
  );

  writeFiles({ "CHANGELOG.md": makeBaseChangelog(anchorSha) });
  runGit(dir, ["add", "CHANGELOG.md"]);
  runGit(dir, ["commit", "--amend", "--no-edit"]);
  const finalAnchorSha = runGit(dir, ["rev-parse", "HEAD"]);
  writeFiles({ "CHANGELOG.md": makeBaseChangelog(finalAnchorSha) });
  runGit(dir, ["add", "CHANGELOG.md"]);
  runGit(dir, ["commit", "--amend", "--no-edit"]);
  const resolvedAnchor = runGit(dir, ["rev-parse", "HEAD"]);

  return {
    dir,
    anchorSha: resolvedAnchor,
    commitFiles,
    git: (args: string[], cwd = dir) => runGit(cwd, args),
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function callReleaseModule<T>(
  fnName: string,
  args: unknown[],
): { ok: true; value: T } | { ok: false; error: string } {
  try {
    const fn = releaseFns[fnName];
    if (fn === undefined) throw new Error(`Unknown release export: ${fnName}`);
    return { ok: true, value: fn(...args) as T };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function runReleaseCli(
  args: string[],
  cwd: string,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [RELEASE_SCRIPT, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: typeof err.status === "number" ? err.status : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

describe("release automation engine", () => {
  it("handles bootstrap anchor validation, historical exclusion, and empty bootstrap baseline", () => {
    const fixture = createReleaseFixture({ withPreAnchor: true });
    try {
      const missingAnchor = callReleaseModule("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: "0000000000000000000000000000000000000000",
          releaseDate: "2026-12-17",
        },
      ]);
      expect(missingAnchor.ok).toBe(false);

      fixture.git(["checkout", "--orphan", "unrelated"]);
      fixture.git(["rm", "-rf", "."]);
      const unrelatedSha = fixture.commitFiles({ "other.txt": "x\n" }, "chore: unrelated root");
      fixture.git(["checkout", "main"]);

      const unrelatedAnchor = callReleaseModule("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: unrelatedSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(unrelatedAnchor.ok).toBe(false);

      const emptyBootstrap = callReleaseModule<{
        shouldRelease: boolean;
        mode: string;
        version: string;
        tag: string;
        notes: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: fixture.anchorSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(emptyBootstrap.ok).toBe(true);
      if (emptyBootstrap.ok) {
        expect(emptyBootstrap.value.shouldRelease).toBe(true);
        expect(emptyBootstrap.value.mode).toBe("bootstrap");
        expect(emptyBootstrap.value.version).toBe("0.2.0");
        expect(emptyBootstrap.value.tag).toBe("v0.2.0");
        expect(emptyBootstrap.value.notes).not.toContain("legacy feature before anchor");
        expect(emptyBootstrap.value.notes).toContain("first versioned");
      }

      const pendingSkip = callReleaseModule<{
        shouldRelease: boolean;
        mode: string;
        reason: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: false,
          bootstrapAnchor: fixture.anchorSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(pendingSkip.ok).toBe(true);
      if (pendingSkip.ok) {
        expect(pendingSkip.value.shouldRelease).toBe(false);
        expect(pendingSkip.value.mode).toBe("skip");
        expect(pendingSkip.value.reason.toLowerCase()).toContain("bootstrap");
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("collects constituent commits across GitHub merge commits once in deterministic order and handles renames and deletions", () => {
    const fixture = createReleaseFixture();
    try {
      fixture.git(["checkout", "-b", "pr-one"]);
      const c1 = fixture.commitFiles(
        { "src/a.ts": "export const a = 1;\n" },
        "feat: add first module",
      );
      fixture.git(["checkout", "main"]);
      fixture.git([
        "merge",
        "--no-ff",
        "pr-one",
        "-m",
        "Merge pull request #1 from prathamdby/pr-one",
      ]);

      fixture.git(["checkout", "-b", "pr-two"]);
      const c2 = fixture.commitFiles(
        { "src/a.ts": null, "src/b.ts": "export const b = 2;\n" },
        "fix: rename runtime module",
      );
      fixture.git(["checkout", "-b", "pr-three", "pr-one"]);
      const c3 = fixture.commitFiles(
        { "src/c.ts": "export const c = 3;\n" },
        "perf: speed up lookup",
      );
      fixture.git(["checkout", "main"]);
      fixture.git([
        "merge",
        "--no-ff",
        "pr-two",
        "-m",
        "Merge pull request #2 from prathamdby/pr-two",
      ]);
      fixture.git([
        "merge",
        "--no-ff",
        "pr-three",
        "-m",
        "Merge pull request #3 from prathamdby/pr-three",
      ]);

      fixture.git(["tag", "unrelated-tag"]);

      const planned = callReleaseModule<{
        shouldRelease: boolean;
        relevantCommitCount: number;
        notes: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: fixture.anchorSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(planned.ok).toBe(true);
      if (planned.ok) {
        expect(planned.value.shouldRelease).toBe(true);
        expect(planned.value.relevantCommitCount).toBe(3);
        expect(planned.value.notes).toContain(c1.slice(0, 7));
        expect(planned.value.notes).toContain(c2.slice(0, 7));
        expect(planned.value.notes).toContain(c3.slice(0, 7));
        expect(planned.value.notes).not.toContain("Merge pull request");
        const c1Matches = planned.value.notes.split(c1).length - 1;
        expect(c1Matches).toBe(1);
      }

      const planAgain = callReleaseModule<{ notes: string }>("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: fixture.anchorSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(planAgain.ok && planned.ok && planAgain.value.notes === planned.value.notes).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("filters internal, site-only, workspace lockfile, and script-only commits while including mixed and runtime dependency commits", () => {
    const fixture = createReleaseFixture({ version: "0.2.0" });
    try {
      fixture.git(["tag", "-a", "v0.2.0", "-m", "Release v0.2.0"]);

      fixture.commitFiles({ "site/index.ts": "export const s = 1;\n" }, "feat: add landing hero");
      fixture.commitFiles(
        {
          "site/package.json": `${JSON.stringify({ name: "pr-agent-landing", version: "0.0.1", dependencies: { "site-only-ui": "2.0.0" } }, null, 2)}\n`,
          "package-lock.json": makeBaseLockfile("0.2.0", "2.0.0"),
        },
        "chore: upgrade site dependency",
      );
      fixture.commitFiles(
        { "scripts/helper.mjs": "export const x = 1;\n" },
        "feat: add internal script",
      );
      const scriptPkg = JSON.parse(makeBasePackageJson("0.2.0")) as {
        scripts: Record<string, string>;
      };
      scriptPkg.scripts.extra = "echo hi";
      fixture.commitFiles(
        { "package.json": `${JSON.stringify(scriptPkg, null, 2)}\n` },
        "chore: add helper npm script",
      );

      const skipped = callReleaseModule<{
        shouldRelease: boolean;
        mode: string;
        relevantCommitCount: number;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          releaseDate: "2026-12-24",
        },
      ]);
      expect(skipped.ok).toBe(true);
      if (skipped.ok) {
        expect(skipped.value.shouldRelease).toBe(false);
        expect(skipped.value.mode).toBe("skip");
        expect(skipped.value.relevantCommitCount).toBe(0);
      }

      const prodDepPkg = JSON.parse(
        fs.readFileSync(path.join(fixture.dir, "package.json"), "utf8"),
      ) as { dependencies: Record<string, string> };
      prodDepPkg.dependencies.pg = "^8.24.0";
      fixture.commitFiles(
        { "package.json": `${JSON.stringify(prodDepPkg, null, 2)}\n` },
        "chore: bump pg dependency",
      );

      const depRelease = callReleaseModule<{
        shouldRelease: boolean;
        version: string;
        bump: string;
        notes: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          releaseDate: "2026-12-24",
        },
      ]);
      expect(depRelease.ok).toBe(true);
      if (depRelease.ok) {
        expect(depRelease.value.shouldRelease).toBe(true);
        expect(depRelease.value.version).toBe("0.2.1");
        expect(depRelease.value.bump).toBe("patch");
        expect(depRelease.value.notes).toContain("### Maintenance");
        expect(depRelease.value.notes).not.toContain("landing hero");
        expect(depRelease.value.notes).not.toContain("internal script");
      }

      fixture.commitFiles(
        {
          "src/mixed.ts": "export const m = 1;\n",
          "assets/banner.png": "binary-placeholder\n",
          "site/footer.ts": "export const f = 1;\n",
        },
        "feat: add mixed runtime feature",
      );

      const mixedRelease = callReleaseModule<{
        shouldRelease: boolean;
        version: string;
        bump: string;
        notes: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          releaseDate: "2026-12-24",
        },
      ]);
      expect(mixedRelease.ok).toBe(true);
      if (mixedRelease.ok) {
        expect(mixedRelease.value.shouldRelease).toBe(true);
        expect(mixedRelease.value.version).toBe("0.3.0");
        expect(mixedRelease.value.bump).toBe("minor");
        expect(mixedRelease.value.notes).toContain("Add mixed runtime feature");
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("applies pre-1.0 vs 1.0+ semver rules, special bullets with continuations, deferred commits, nonconforming commits, and manual bump bounds", () => {
    const fixture = createReleaseFixture({ version: "0.3.0" });
    try {
      fixture.git(["tag", "-a", "v0.3.0", "-m", "Release v0.3.0"]);

      fixture.commitFiles({ "src/r.ts": "export const r = 1;\n" }, "refactor: simplify state");
      fixture.commitFiles(
        { "docs/operations.md": "# Operations\nUpdated.\n" },
        "docs: clarify worker drain",
      );
      fixture.commitFiles({ "src/misc.ts": "export const x = 1;\n" }, "unconventional direct push");

      const deferredSkip = callReleaseModule<{
        shouldRelease: boolean;
        unclassifiedCommits: Array<{ sha: string; subject: string }>;
      }>("planRelease", [{ repoDir: fixture.dir, releaseDate: "2026-12-24" }]);
      expect(deferredSkip.ok).toBe(true);
      if (deferredSkip.ok) {
        expect(deferredSkip.value.shouldRelease).toBe(false);
        expect(deferredSkip.value.unclassifiedCommits).toHaveLength(1);
      }

      const manualDeferred = callReleaseModule<{
        shouldRelease: boolean;
        version: string;
        bump: string;
        notes: string;
      }>("planRelease", [{ repoDir: fixture.dir, bump: "patch", releaseDate: "2026-12-24" }]);
      expect(manualDeferred.ok).toBe(true);
      if (manualDeferred.ok) {
        expect(manualDeferred.value.shouldRelease).toBe(true);
        expect(manualDeferred.value.version).toBe("0.3.1");
        expect(manualDeferred.value.notes).toContain("### Changed");
        expect(manualDeferred.value.notes).toContain("### Documentation");
        expect(manualDeferred.value.notes).toContain("Unconventional direct push");
      }

      fixture.commitFiles(
        { "src/breaking.ts": "export const b = 1;\n" },
        "feat: replace worker format",
        [
          "- Breaking: Remove the old worker configuration",
          "  across web and worker processes",
          "- Upgrade: Restart both processes together",
          "- Security: Redact nested token fields",
        ].join("\n"),
      );

      const pre1Breaking = callReleaseModule<{
        version: string;
        bump: string;
        notes: string;
      }>("planRelease", [{ repoDir: fixture.dir, bump: "patch", releaseDate: "2026-12-24" }]);
      expect(pre1Breaking.ok).toBe(true);
      if (pre1Breaking.ok) {
        expect(pre1Breaking.value.version).toBe("0.4.0");
        expect(pre1Breaking.value.bump).toBe("minor");
        const notes = pre1Breaking.value.notes;
        expect(notes).toContain(
          "Remove the old worker configuration across web and worker processes",
        );
        expect(notes.indexOf("### Breaking changes")).toBeLessThan(notes.indexOf("### Security"));
        expect(notes.indexOf("### Security")).toBeLessThan(notes.indexOf("### Upgrade notes"));
        expect(notes.indexOf("### Upgrade notes")).toBeLessThan(notes.indexOf("### Added"));
        expect(notes.indexOf("### Added")).toBeLessThan(notes.indexOf("### Changed"));
        expect(notes.indexOf("### Changed")).toBeLessThan(notes.indexOf("### Documentation"));
      }

      const explicitMajor = callReleaseModule<{ version: string; bump: string }>("planRelease", [
        { repoDir: fixture.dir, bump: "major", releaseDate: "2026-12-24" },
      ]);
      expect(explicitMajor.ok).toBe(true);
      if (explicitMajor.ok) {
        expect(explicitMajor.value.version).toBe("1.0.0");
        expect(explicitMajor.value.bump).toBe("major");
      }

      fixture.commitFiles(
        { "src/bad.ts": "export const bad = 1;\n" },
        "fix: empty bullet case",
        "- Security:   ",
      );
      const emptyBullet = callReleaseModule("planRelease", [
        { repoDir: fixture.dir, releaseDate: "2026-12-24" },
      ]);
      expect(emptyBullet.ok).toBe(false);
    } finally {
      fixture.cleanup();
    }

    const post1 = createReleaseFixture({ version: "1.2.3" });
    try {
      post1.git(["tag", "-a", "v1.2.3", "-m", "Release v1.2.3"]);
      post1.commitFiles(
        { "src/api.ts": "export const v = 2;\n" },
        "refactor: change public contract",
        "- Breaking: Drop legacy webhook payload format",
      );
      const post1Breaking = callReleaseModule<{ version: string; bump: string }>("planRelease", [
        { repoDir: post1.dir, releaseDate: "2026-12-24" },
      ]);
      expect(post1Breaking.ok).toBe(true);
      if (post1Breaking.ok) {
        expect(post1Breaking.value.version).toBe("2.0.0");
        expect(post1Breaking.value.bump).toBe("major");
      }
    } finally {
      post1.cleanup();
    }
  });

  it("detects new migrations in execution order, drops reverted migrations, and rejects modified or deleted released migrations", () => {
    const fixture = createReleaseFixture({ version: "0.2.0" });
    try {
      fixture.git(["tag", "-a", "v0.2.0", "-m", "Release v0.2.0"]);
      fixture.commitFiles(
        {
          "migrations/003_third.sql": "CREATE TABLE t3 (id int);\n",
          "migrations/002_second.sql": "CREATE TABLE t2 (id int);\n",
          "migrations/004_reverted.sql": "CREATE TABLE t4 (id int);\n",
        },
        "add database tables",
      );
      fixture.commitFiles(
        { "migrations/004_reverted.sql": null },
        "chore: revert temporary migration",
      );

      const migPlan = callReleaseModule<{
        shouldRelease: boolean;
        version: string;
        newMigrations: string[];
        notes: string;
      }>("planRelease", [{ repoDir: fixture.dir, releaseDate: "2026-12-24" }]);
      expect(migPlan.ok).toBe(true);
      if (migPlan.ok) {
        expect(migPlan.value.shouldRelease).toBe(true);
        expect(migPlan.value.version).toBe("0.2.1");
        expect(migPlan.value.newMigrations).toEqual(["002_second.sql", "003_third.sql"]);
        expect(migPlan.value.notes).toContain("### Upgrade notes");
        expect(migPlan.value.notes).toContain("`002_second.sql`");
        expect(migPlan.value.notes).toContain("`003_third.sql`");
        expect(migPlan.value.notes).not.toContain("004_reverted.sql");
      }

      fixture.commitFiles(
        { "migrations/001_init.sql": "CREATE TABLE t1 (id bigint);\n" },
        "fix: edit old migration",
      );
      const modifiedMig = callReleaseModule("planRelease", [
        { repoDir: fixture.dir, releaseDate: "2026-12-24" },
      ]);
      expect(modifiedMig.ok).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it("renders safe oxfmt-clean changelogs, preserves prior sections byte-for-byte, applies exact three files, and guards dirty/invalid state", () => {
    const fixture = createReleaseFixture();
    try {
      fixture.commitFiles(
        { "src/unsafe.ts": "export const u = 1;\n" },
        "feat: escape <script>alert(1)</script> [link](https://evil.test) \\[trick\\](https://evil.test) \u201cquoted\u201d \u2018ok\u2019 @someone \x07 end",
      );

      const firstPlan = callReleaseModule<{
        version: string;
        changelog: string;
        notes: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: fixture.anchorSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(firstPlan.ok).toBe(true);
      if (!firstPlan.ok) return;

      expect(firstPlan.value.notes).not.toContain("<script>");
      expect(firstPlan.value.notes).not.toContain("[link](https://evil.test)");
      expect(firstPlan.value.notes).toContain("\\\\\\[trick\\\\\\](https://evil.test)");
      expect(firstPlan.value.notes).toContain(`"quoted" 'ok'`);
      expect(firstPlan.value.notes).toContain("`@someone`");
      expect(firstPlan.value.notes).not.toContain("\x07");

      const applied = callReleaseModule("applyRelease", [
        { repoDir: fixture.dir, plan: firstPlan.value },
      ]);
      expect(applied.ok).toBe(true);

      const changedFiles = fixture
        .git(["diff", "--name-only"])
        .split("\n")
        .filter(Boolean)
        .toSorted((a, b) => a.localeCompare(b));
      expect(changedFiles).toEqual(["CHANGELOG.md", "package-lock.json", "package.json"]);

      const pkg = JSON.parse(fs.readFileSync(path.join(fixture.dir, "package.json"), "utf8")) as {
        version: string;
      };
      const lock = JSON.parse(
        fs.readFileSync(path.join(fixture.dir, "package-lock.json"), "utf8"),
      ) as {
        version: string;
        packages: Record<string, { version: string }>;
      };
      expect(pkg.version).toBe("0.2.0");
      expect(lock.version).toBe("0.2.0");
      expect(lock.packages[""]?.version).toBe("0.2.0");
      expect(lock.packages.site?.version).toBe("0.0.1");

      execFileSync(
        path.join(process.cwd(), "node_modules", ".bin", "oxfmt"),
        ["--check", path.join(fixture.dir, "CHANGELOG.md")],
        { cwd: process.cwd(), encoding: "utf8" },
      );

      const dirtyRetry = callReleaseModule("applyRelease", [
        { repoDir: fixture.dir, plan: firstPlan.value },
      ]);
      expect(dirtyRetry.ok).toBe(false);

      fixture.git(["add", "package.json", "package-lock.json", "CHANGELOG.md"]);
      fixture.git(["commit", "-m", "chore: release v0.2.0"]);
      execFileSync(process.execPath, [COMMIT_CHECKER_SCRIPT, "--base", "HEAD^", "--head", "HEAD"], {
        cwd: fixture.dir,
        encoding: "utf8",
      });
      fixture.git(["tag", "-a", "v0.2.0", "-m", "Release v0.2.0"]);

      const v020Changelog = fs.readFileSync(path.join(fixture.dir, "CHANGELOG.md"), "utf8");
      const v020SectionStart = v020Changelog.indexOf("## [0.2.0]");
      const v020LinksStart = v020Changelog.indexOf("[Unreleased]:");
      const preservedV020Section = v020Changelog.slice(v020SectionStart, v020LinksStart);

      fixture.commitFiles({ "src/next.ts": "export const n = 1;\n" }, "fix: preserve history");
      const secondPlan = callReleaseModule<{
        version: string;
        changelog: string;
      }>("planRelease", [{ repoDir: fixture.dir, releaseDate: "2026-12-24" }]);
      expect(secondPlan.ok).toBe(true);
      if (secondPlan.ok) {
        expect(secondPlan.value.version).toBe("0.2.1");
        expect(secondPlan.value.changelog).toContain(preservedV020Section);
        expect(secondPlan.value.changelog).toContain(
          "[Unreleased]: https://github.com/prathamdby/pr-agent/compare/v0.2.1...main",
        );
        expect(secondPlan.value.changelog).toContain(
          "[0.2.1]: https://github.com/prathamdby/pr-agent/compare/v0.2.0...v0.2.1",
        );
        expect(secondPlan.value.changelog).toContain(
          `[0.2.0]: https://github.com/prathamdby/pr-agent/compare/${fixture.anchorSha}...v0.2.0`,
        );
      }

      const duplicatePlan = callReleaseModule("renderChangelog", [
        v020Changelog,
        {
          version: "0.2.0",
          previousRef: fixture.anchorSha,
          releaseDate: "2026-12-24",
          notes: "### Fixed\n\n- Duplicate",
          repoUrl: "https://github.com/prathamdby/pr-agent",
        },
      ]);
      expect(duplicatePlan.ok).toBe(false);

      const badChangelog = callReleaseModule("renderChangelog", [
        "# Broken\n",
        {
          version: "0.2.1",
          previousRef: "v0.2.0",
          releaseDate: "2026-12-24",
          notes: "### Fixed\n\n- Item",
          repoUrl: "https://github.com/prathamdby/pr-agent",
        },
      ]);
      expect(badChangelog.ok).toBe(false);

      const extracted = callReleaseModule<{
        heading: string;
        section: string;
        compareUrl: string | null;
      }>("extractChangelogSection", [v020Changelog, "0.2.0"]);
      expect(extracted.ok).toBe(true);
      if (extracted.ok) {
        expect(extracted.value.heading).toBe("## [0.2.0] - 2026-12-17");
        expect(extracted.value.section).toContain("### Added");
        expect(extracted.value.compareUrl).toBe(
          `https://github.com/prathamdby/pr-agent/compare/${fixture.anchorSha}...v0.2.0`,
        );
      }

      const renderedBody = callReleaseModule<string>("renderGithubReleaseBody", [
        {
          changelogContent: v020Changelog,
          version: "0.2.0",
          image: "ghcr.io/prathamdby/pr-agent:v0.2.0",
          digest: "sha256:abcdef0123456789",
          previousRef: fixture.anchorSha,
        },
      ]);
      expect(renderedBody.ok).toBe(true);
      if (renderedBody.ok) {
        expect(renderedBody.value).toContain("### Added");
        expect(renderedBody.value).toContain("Image: `ghcr.io/prathamdby/pr-agent:v0.2.0`");
        expect(renderedBody.value).toContain("Digest: `sha256:abcdef0123456789`");
        expect(renderedBody.value).toContain(
          `Full diff: https://github.com/prathamdby/pr-agent/compare/${fixture.anchorSha}...v0.2.0`,
        );
      }

      const hugeChangelog = [
        "# Changelog",
        "",
        "## [Unreleased]",
        "",
        "## [0.2.0] - 2026-12-17",
        "",
        "### Added",
        "",
        `- ${"x".repeat(125_000)}`,
        "",
        `[Unreleased]: https://github.com/prathamdby/pr-agent/compare/v0.2.0...main`,
        `[0.2.0]: https://github.com/prathamdby/pr-agent/compare/${fixture.anchorSha}...v0.2.0`,
        "",
      ].join("\n");
      const boundedBody = callReleaseModule<string>("renderGithubReleaseBody", [
        {
          changelogContent: hugeChangelog,
          version: "0.2.0",
          image: "ghcr.io/prathamdby/pr-agent:v0.2.0",
          digest: "sha256:abcdef0123456789",
          previousRef: fixture.anchorSha,
        },
      ]);
      expect(boundedBody.ok).toBe(true);
      if (boundedBody.ok) {
        expect(boundedBody.value.length).toBeLessThan(120_000);
        expect(boundedBody.value).toContain("exceed GitHub's release body size limit");
        expect(boundedBody.value).toContain("Digest: `sha256:abcdef0123456789`");
      }

      const missingBody = callReleaseModule<string>("renderGithubReleaseBody", [
        {
          changelogContent: v020Changelog,
          version: "9.9.9",
          image: "ghcr.io/prathamdby/pr-agent:v9.9.9",
          digest: "sha256:abcdef0123456789",
        },
      ]);
      expect(missingBody.ok).toBe(false);

      const cliStatusBefore = fixture.git(["status", "--porcelain"]);
      const cliDryRun = runReleaseCli(
        ["--dry-run", "--output-json", "--date", "2026-12-24"],
        fixture.dir,
      );
      expect(cliDryRun.status).toBe(0);
      expect(fixture.git(["status", "--porcelain"])).toBe(cliStatusBefore);
      const cliPlan = JSON.parse(cliDryRun.stdout) as {
        shouldRelease: boolean;
        version: string;
        tag: string;
        mode: string;
      };
      expect(cliPlan.shouldRelease).toBe(true);
      expect(cliPlan.version).toBe("0.2.1");
      expect(cliPlan.tag).toBe("v0.2.1");
      expect(cliPlan.mode).toBe("release");

      const cliVerify = runReleaseCli(
        ["--verify-tag", "v0.2.0", "--main-ref", "HEAD", "--output-json"],
        fixture.dir,
      );
      expect(cliVerify.status).toBe(0);
      const cliVerified = JSON.parse(cliVerify.stdout) as { tag: string; version: string };
      expect(cliVerified.tag).toBe("v0.2.0");
      expect(cliVerified.version).toBe("0.2.0");

      const cliAlias = runReleaseCli(["--check-alias", "0.2.0", "--output-json"], fixture.dir);
      expect(cliAlias.status).toBe(0);
      expect(JSON.parse(cliAlias.stdout)).toEqual({
        updateLatest: true,
        updateMinor: true,
        minorTag: "0.2",
      });

      const cliNotes = runReleaseCli(
        [
          "--release-notes",
          "--version",
          "0.2.0",
          "--image",
          "ghcr.io/prathamdby/pr-agent:v0.2.0",
          "--digest",
          "sha256:abcdef0123456789",
        ],
        fixture.dir,
      );
      expect(cliNotes.status).toBe(0);
      expect(cliNotes.stdout).toContain("ghcr.io/prathamdby/pr-agent:v0.2.0");
      expect(cliNotes.stdout).toContain("sha256:abcdef0123456789");

      const v020CommitSha = fixture.git(["rev-list", "-n", "1", "v0.2.0"]);
      const cliResume = runReleaseCli(
        [
          "--resume-plan",
          "--tag",
          "v0.2.0",
          "--main-ref",
          "HEAD",
          "--release-state",
          "missing",
          "--output-json",
        ],
        fixture.dir,
      );
      expect(cliResume.status).toBe(0);
      const resumePlan = JSON.parse(cliResume.stdout) as {
        shouldResume: boolean;
        mode: string;
        candidateSha: string;
        previousRef: string;
        version: string;
      };
      expect(resumePlan.shouldResume).toBe(true);
      expect(resumePlan.mode).toBe("resume");
      expect(resumePlan.candidateSha).toBe(v020CommitSha);
      expect(resumePlan.version).toBe("0.2.0");
      expect(resumePlan.previousRef).toBe("357f07cb5073219196c1f6846ecf83387f23c711");

      const appliedV021 = callReleaseModule("applyRelease", [
        { repoDir: fixture.dir, plan: secondPlan.ok ? secondPlan.value : null },
      ]);
      expect(appliedV021.ok).toBe(true);
      fixture.git(["add", "package.json", "package-lock.json", "CHANGELOG.md"]);
      fixture.git(["commit", "-m", "chore: release v0.2.1"]);
      fixture.git(["tag", "-a", "v0.2.1", "-m", "Release v0.2.1"]);
      const v021CommitSha = fixture.git(["rev-list", "-n", "1", "v0.2.1"]);
      const cliResumeV021 = runReleaseCli(
        [
          "--resume-plan",
          "--tag",
          "v0.2.1",
          "--main-ref",
          "HEAD",
          "--release-state",
          "missing",
          "--output-json",
        ],
        fixture.dir,
      );
      expect(cliResumeV021.status).toBe(0);
      const resumeV021 = JSON.parse(cliResumeV021.stdout) as {
        shouldResume: boolean;
        mode: string;
        candidateSha: string;
        previousRef: string;
      };
      expect(resumeV021.shouldResume).toBe(true);
      expect(resumeV021.mode).toBe("resume");
      expect(resumeV021.candidateSha).toBe(v021CommitSha);
      expect(resumeV021.previousRef).toBe("v0.2.0");
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects conflicting tags, version disagreement, empty manual bumps, and invalid CLI combinations", () => {
    const fixture = createReleaseFixture({ version: "0.2.0" });
    try {
      fixture.git(["tag", "-a", "v0.2.0", "-m", "Release v0.2.0"]);
      const emptyManual = callReleaseModule("planRelease", [
        { repoDir: fixture.dir, bump: "patch", releaseDate: "2026-12-24" },
      ]);
      expect(emptyManual.ok).toBe(false);

      fixture.commitFiles({ "src/x.ts": "export const x = 1;\n" }, "fix: trigger patch");
      fixture.git(["tag", "v0.2.1"]);
      const conflictingTag = callReleaseModule("planRelease", [
        { repoDir: fixture.dir, releaseDate: "2026-12-24" },
      ]);
      expect(conflictingTag.ok).toBe(false);
      fixture.git(["tag", "-d", "v0.2.1"]);

      fixture.commitFiles({ "package.json": makeBasePackageJson("0.9.9") }, "chore: drift version");
      const versionMismatch = callReleaseModule("planRelease", [
        { repoDir: fixture.dir, releaseDate: "2026-12-24" },
      ]);
      expect(versionMismatch.ok).toBe(false);

      const badCliCombo = runReleaseCli(["--dry-run", "--write"], fixture.dir);
      expect(badCliCombo.status).not.toBe(0);
      const badBootstrapBump = runReleaseCli(
        ["--dry-run", "--bootstrap", "0.2.0", "--bump", "minor"],
        fixture.dir,
      );
      expect(badBootstrapBump.status).not.toBe(0);
      const badUnknownFlag = runReleaseCli(["--unknown-flag"], fixture.dir);
      expect(badUnknownFlag.status).not.toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  it("enforces atomic detached publication, tree hash matching, interrupted-release recovery, and safe alias promotion", () => {
    const fixture = createReleaseFixture();
    const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-remote-"));
    try {
      runGit(remoteDir, ["init", "--bare", "-b", "main"]);
      fixture.git(["remote", "add", "origin", remoteDir]);
      fixture.commitFiles({ "src/feat.ts": "export const f = 1;\n" }, "feat: add releaseable work");
      fixture.git(["push", "-u", "origin", "main"]);

      const candidateSha = fixture.git(["rev-parse", "HEAD"]);
      const plan = callReleaseModule<{
        version: string;
        tag: string;
      }>("planRelease", [
        {
          repoDir: fixture.dir,
          bootstrap: true,
          bootstrapAnchor: fixture.anchorSha,
          candidateSha,
          releaseDate: "2026-12-17",
        },
      ]);
      expect(plan.ok).toBe(true);
      if (!plan.ok) return;

      fixture.git(["checkout", "--detach", candidateSha]);
      const applied = callReleaseModule("applyRelease", [
        { repoDir: fixture.dir, plan: plan.value },
      ]);
      expect(applied.ok).toBe(true);
      fixture.git(["add", "package.json", "package-lock.json", "CHANGELOG.md"]);
      const verifiedTree = fixture.git(["write-tree"]);
      fixture.git(["commit", "-m", `chore: release ${plan.value.tag}`]);
      const releaseSha = fixture.git(["rev-parse", "HEAD"]);
      expect(fixture.git(["rev-parse", "HEAD^{tree}"])).toBe(verifiedTree);
      fixture.git(["tag", "-a", plan.value.tag, "-m", `Release ${plan.value.tag}`]);

      fixture.git([
        "push",
        "--atomic",
        "origin",
        "HEAD:refs/heads/main",
        `refs/tags/${plan.value.tag}:refs/tags/${plan.value.tag}`,
      ]);
      expect(runGit(remoteDir, ["rev-parse", "refs/heads/main"])).toBe(releaseSha);
      expect(runGit(remoteDir, ["rev-parse", `refs/tags/${plan.value.tag}^{commit}`])).toBe(
        releaseSha,
      );

      fixture.git(["checkout", "main"]);
      fixture.git(["pull", "--ff-only", "origin", "main"]);
      const afterReleaseSha = fixture.commitFiles(
        { "src/later.ts": "export const later = true;\n" },
        "feat: merge new work after partial release",
      );
      fixture.git(["push", "origin", "main"]);

      const verifiedTag = callReleaseModule<{
        valid: boolean;
        tag: string;
        version: string;
        commitSha: string;
      }>("verifyTaggedReleaseCommit", [
        {
          repoDir: fixture.dir,
          tag: "v0.2.0",
          mainRef: afterReleaseSha,
        },
      ]);
      expect(verifiedTag.ok).toBe(true);
      if (verifiedTag.ok) {
        expect(verifiedTag.value.valid).toBe(true);
        expect(verifiedTag.value.commitSha).toBe(releaseSha);
      }

      fixture.git(["checkout", "--detach", releaseSha]);
      const competingSha = fixture.commitFiles(
        { "src/race.ts": "export const race = true;\n" },
        "chore: release v0.2.1",
      );
      fixture.git(["tag", "-a", "v0.2.1", "-m", "Release v0.2.1"]);

      const racingPushFailed = (() => {
        try {
          fixture.git([
            "push",
            "--atomic",
            "origin",
            "HEAD:refs/heads/main",
            "refs/tags/v0.2.1:refs/tags/v0.2.1",
          ]);
          return false;
        } catch {
          return true;
        }
      })();
      expect(racingPushFailed).toBe(true);
      expect(runGit(remoteDir, ["rev-parse", "refs/heads/main"])).toBe(afterReleaseSha);
      expect(runGit(remoteDir, ["tag", "-l", "v0.2.1"])).toBe("");

      fixture.git(["checkout", "main"]);
      const tagConflictSha = fixture.commitFiles(
        { "src/conflict.ts": "export const c = true;\n" },
        "chore: release v0.2.0",
      );
      fixture.git(["tag", "-f", "-a", "v0.2.0", "-m", "Conflicting v0.2.0"]);
      const tagConflictFailed = (() => {
        try {
          fixture.git([
            "push",
            "--atomic",
            "origin",
            "HEAD:refs/heads/main",
            "refs/tags/v0.2.0:refs/tags/v0.2.0",
          ]);
          return false;
        } catch {
          return true;
        }
      })();
      expect(tagConflictFailed).toBe(true);
      expect(runGit(remoteDir, ["rev-parse", "refs/heads/main"])).toBe(afterReleaseSha);
      expect(runGit(remoteDir, ["rev-parse", "refs/tags/v0.2.0^{commit}"])).toBe(releaseSha);
      expect(competingSha).not.toBe(tagConflictSha);

      const resumeMissingImage = callReleaseModule<{ action: string }>("decideRecoveryAction", [
        {
          tagExists: true,
          tagMatchesRelease: true,
          imageState: "missing",
          aliasesComplete: false,
          githubReleaseState: "missing",
        },
      ]);
      expect(resumeMissingImage.ok && resumeMissingImage.value.action).toBe("publish_image");

      const reuseExistingImage = callReleaseModule<{ action: string }>("decideRecoveryAction", [
        {
          tagExists: true,
          tagMatchesRelease: true,
          imageState: "matching",
          aliasesComplete: false,
          githubReleaseState: "missing",
        },
      ]);
      expect(reuseExistingImage.ok && reuseExistingImage.value.action).toBe("promote_aliases");

      const publishMissingRelease = callReleaseModule<{ action: string }>("decideRecoveryAction", [
        {
          tagExists: true,
          tagMatchesRelease: true,
          imageState: "matching",
          aliasesComplete: true,
          githubReleaseState: "missing",
        },
      ]);
      expect(publishMissingRelease.ok && publishMissingRelease.value.action).toBe(
        "publish_github_release",
      );

      const alreadyComplete = callReleaseModule<{ action: string }>("decideRecoveryAction", [
        {
          tagExists: true,
          tagMatchesRelease: true,
          imageState: "matching",
          aliasesComplete: true,
          githubReleaseState: "matching",
        },
      ]);
      expect(alreadyComplete.ok && alreadyComplete.value.action).toBe("noop_complete");

      const apiError = callReleaseModule("decideRecoveryAction", [
        {
          tagExists: true,
          tagMatchesRelease: true,
          imageState: "matching",
          aliasesComplete: true,
          githubReleaseState: "api_error",
        },
      ]);
      expect(apiError.ok).toBe(false);

      const conflictImage = callReleaseModule("decideRecoveryAction", [
        {
          tagExists: true,
          tagMatchesRelease: true,
          imageState: "conflict",
          aliasesComplete: false,
          githubReleaseState: "missing",
        },
      ]);
      expect(conflictImage.ok).toBe(false);

      const aliasStale = callReleaseModule<{ updateLatest: boolean; updateMinor: boolean }>(
        "shouldUpdateFloatingAlias",
        ["0.2.1", ["v0.2.0", "v0.2.1", "v0.2.2", "v0.3.0"]],
      );
      expect(aliasStale.ok).toBe(true);
      if (aliasStale.ok) {
        expect(aliasStale.value.updateLatest).toBe(false);
        expect(aliasStale.value.updateMinor).toBe(false);
      }

      const aliasLatestMinorNotGlobal = callReleaseModule<{
        updateLatest: boolean;
        updateMinor: boolean;
      }>("shouldUpdateFloatingAlias", ["0.2.2", ["v0.2.0", "v0.2.1", "v0.2.2", "v0.3.0"]]);
      expect(aliasLatestMinorNotGlobal.ok).toBe(true);
      if (aliasLatestMinorNotGlobal.ok) {
        expect(aliasLatestMinorNotGlobal.value.updateLatest).toBe(false);
        expect(aliasLatestMinorNotGlobal.value.updateMinor).toBe(true);
      }

      const aliasNewest = callReleaseModule<{ updateLatest: boolean; updateMinor: boolean }>(
        "shouldUpdateFloatingAlias",
        ["0.3.0", ["v0.2.0", "v0.2.2", "v0.3.0"]],
      );
      expect(aliasNewest.ok).toBe(true);
      if (aliasNewest.ok) {
        expect(aliasNewest.value.updateLatest).toBe(true);
        expect(aliasNewest.value.updateMinor).toBe(true);
      }
    } finally {
      fixture.cleanup();
      fs.rmSync(remoteDir, { recursive: true, force: true });
    }
  });
});
