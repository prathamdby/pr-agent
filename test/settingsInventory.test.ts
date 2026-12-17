import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { ENV, EXTERNAL_ENV } from "../src/settings/index.ts";

const ENV_EXAMPLE_PATH = path.join(process.cwd(), ".env.example");
const LOCK_PATH = path.join(process.cwd(), "package-lock.json");
const PACKAGE_JSON_PATH = path.join(process.cwd(), "package.json");
const CI_PATH = path.join(process.cwd(), ".github", "workflows", "ci.yml");

function parseEnvExampleKeys(content: string): string[] {
  const keys: string[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    keys.push(trimmed.slice(0, eq).trim());
  }
  return keys;
}

describe("settings inventory", () => {
  it("ENV keys match loadConfig surface", () => {
    const envValues = Object.values(ENV);
    expect(envValues).toContain("PORT");
    expect(envValues).toContain("DATABASE_URL");
    expect(envValues).toContain("POSTHOG_PROJECT_TOKEN");
    expect(envValues).toContain("POSTHOG_HOST");
    expect(envValues).toContain("REVIEW_SPECIALIST_TIMEOUT_MS");
    expect(envValues).not.toContain("REVIEW_RECOVERY_ENABLED");
    expect(new Set(envValues).size).toBe(envValues.length);
    expect(envValues).toContain("PI_ORCHESTRATOR_PROVIDER");
    expect(envValues).toContain("PI_ORCHESTRATOR_MODEL");
    expect(envValues).toContain("PI_FALLBACK_PROVIDER");
    expect(envValues).toContain("PI_FALLBACK_MODEL");
    expect(envValues).toContain("PI_THINKING_CEILING");
    expect(envValues).toContain("PI_PROVIDER_RETRY_MAX");
    expect(envValues).toContain("PI_PROVIDER_MAX_RETRY_DELAY_MS");
    expect(envValues).toContain("AGENT_EVENTS_ENABLED");
    expect(envValues).toContain("AGENT_EVENTS_RETENTION_SECONDS");
    expect(envValues).not.toContain("CODE_INDEX_MODE");
    expect(envValues).not.toContain("FINDING_HISTORY_ENABLED");
    expect(envValues).not.toContain("FINDING_HISTORY_DISMISS_SUPPRESS_AFTER");
    expect(envValues).not.toContain("FINDING_HISTORY_LOOKBACK_DAYS");
    expect(envValues).not.toContain("TRACES_MODE");
    expect(envValues).not.toContain("TRACES_RETENTION_SECONDS");
    expect(envValues).not.toContain("TRACES_BUFFER_MAX_SPANS");
    expect(envValues).not.toContain("CONTEXT7_API_KEY");
    expect(envValues.length).toBe(72);
    expect(envValues).toContain("REVIEW_TESTS_EVIDENCE");
    expect(envValues).toContain("REVIEW_CHECK_FAIL_SEVERITY");
  });

  it("docs/features.md documents every FEATURE_* key", () => {
    const featuresDoc = fs.readFileSync(path.join(process.cwd(), "docs", "features.md"), "utf8");
    const featureKeys = Object.values(ENV).filter((key) => key.startsWith("FEATURE_"));
    expect(featureKeys.length).toBe(9);
    for (const key of featureKeys) {
      expect(featuresDoc.includes(key), `missing ${key} in docs/features.md`).toBe(true);
    }
  });

  it("docs/configuration.md documents every ENV and EXTERNAL_ENV key", () => {
    const configurationDoc = fs.readFileSync(
      path.join(process.cwd(), "docs", "configuration.md"),
      "utf8",
    );
    for (const key of [...Object.values(ENV), ...Object.values(EXTERNAL_ENV)]) {
      expect(
        new RegExp(`(?<![A-Z0-9_])${key}(?![A-Z0-9_])`).test(configurationDoc),
        `missing ${key} in docs/configuration.md; add a row for every env key`,
      ).toBe(true);
    }
  });

  it("keeps the CI check job and npm run check on one ordered step list", () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const checkScript = pkg.scripts?.["check"];
    expect(typeof checkScript, "package.json must define the check script").toBe("string");
    const workflow = parseYaml(fs.readFileSync(CI_PATH, "utf8")) as {
      jobs?: { check?: { steps?: { run?: string }[] } };
    };
    const runSteps = (workflow.jobs?.check?.steps ?? [])
      .map((step) => step.run)
      .filter((run): run is string => typeof run === "string");
    const installIndex = runSteps.indexOf("npm ci");
    expect(installIndex, "the CI check job must run npm ci").toBeGreaterThanOrEqual(0);
    expect(
      runSteps.slice(installIndex + 1),
      "CI check job and npm run check must list the same steps in the same order; edit both",
    ).toEqual((checkScript ?? "").split(" && "));
  });

  it(".env.example documents every loadConfig env key", () => {
    const content = fs.readFileSync(ENV_EXAMPLE_PATH, "utf8");
    const documented = parseEnvExampleKeys(content);
    const documentedSet = new Set(documented);
    const cataloguedKeys: ReadonlySet<string> = new Set([
      ...Object.values(ENV),
      ...Object.values(EXTERNAL_ENV),
    ]);

    for (const key of Object.values(ENV)) {
      expect(documentedSet.has(key), `missing ${key} in .env.example`).toBe(true);
    }

    for (const key of documented) {
      expect(cataloguedKeys.has(key), `${key} in .env.example is not catalogued`).toBe(true);
    }
  });

  it("npm applies the shared install policy from both workspace directories", () => {
    const cli = process.env.npm_execpath;
    expect(cli).toBeTruthy();
    if (!cli) throw new Error("Run the suite through npm run test");
    const config = JSON.parse(
      execFileSync(process.execPath, [cli, "config", "list", "--json"], {
        encoding: "utf8",
      }),
    );
    expect(config["min-release-age"]).toBe(7);
    expect(config["min-release-age-exclude"]).toEqual([
      "@tanstack/redact",
      "@interfere/landmines",
      "spock-cli",
      "tear-spock",
      "@anomaly/tear*",
    ]);
    expect(config["legacy-peer-deps"]).toBe(true);
    expect(config["ignore-scripts"]).toBe(true);
    expect(config["engine-strict"]).toBe(true);
    const environment = execFileSync(process.execPath, [cli, "run", "env"], {
      cwd: path.join(process.cwd(), "site"),
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) =>
        /^(npm_config_local_prefix|npm_config_ignore_scripts|npm_config_legacy_peer_deps|npm_config_engine_strict)=/.test(
          line,
        ),
      )
      .toSorted();
    expect(environment).toEqual(
      [
        `npm_config_local_prefix=${process.cwd()}`,
        "npm_config_ignore_scripts=true",
        "npm_config_legacy_peer_deps=true",
        "npm_config_engine_strict=true",
      ].toSorted(),
    );
  });

  it("the root lock includes each workspace and its declared dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
      workspaces?: string[];
    };
    const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    const workspaces = pkg.workspaces ?? [];
    expect(workspaces.length).toBeGreaterThan(0);
    for (const workspace of ["", ...workspaces]) {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), workspace, "package.json"), "utf8"),
      );
      expect(lock.packages[workspace]?.dependencies).toEqual(manifest.dependencies);
      expect(lock.packages[workspace]?.devDependencies).toEqual(manifest.devDependencies);
    }
  });

  it("keeps the supported Node range in sync across installs and CI", () => {
    const range = "^22.22.0 || >=24.11.0";
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
    const site = JSON.parse(fs.readFileSync(path.join(process.cwd(), "site/package.json"), "utf8"));
    const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    const workflow = parseYaml(fs.readFileSync(CI_PATH, "utf8"));
    expect(pkg.engines?.node).toBe(range);
    expect(pkg.devEngines?.runtime?.version).toBe(range);
    expect(site.engines?.node).toBe(range);
    expect(lock.packages[""]?.engines?.node).toBe(range);
    expect(lock.packages.site?.engines?.node).toBe(range);
    expect(workflow.jobs?.check?.strategy?.matrix?.node).toContain("22.22.0");
  });

  it("enforces release workflow triggers, permissions, pinning, and safety contracts", () => {
    const releasePath = path.join(process.cwd(), ".github", "workflows", "release.yml");
    const workflow = parseYaml(fs.readFileSync(releasePath, "utf8")) as {
      on?: {
        schedule?: Array<{ cron?: string }>;
        workflow_dispatch?: {
          inputs?: {
            dry_run?: { type?: string; default?: unknown };
            bump?: { type?: string; default?: unknown; options?: string[] };
            bootstrap?: { type?: string; default?: unknown };
          };
        };
      };
      permissions?: Record<string, string>;
      concurrency?: { group?: string; "cancel-in-progress"?: boolean };
      jobs?: Record<
        string,
        {
          if?: string;
          needs?: string | string[];
          permissions?: Record<string, string>;
          steps?: Array<{ uses?: string; with?: Record<string, unknown> }>;
        }
      >;
    };

    expect(workflow.on?.schedule).toEqual([{ cron: "17 9 * * 2" }]);
    expect(workflow.on?.workflow_dispatch?.inputs?.dry_run?.type).toBe("boolean");
    expect(workflow.on?.workflow_dispatch?.inputs?.dry_run?.default).toBe(true);
    expect(workflow.on?.workflow_dispatch?.inputs?.bump?.type).toBe("choice");
    expect(workflow.on?.workflow_dispatch?.inputs?.bump?.default).toBe("auto");
    expect(workflow.on?.workflow_dispatch?.inputs?.bump?.options).toEqual([
      "auto",
      "patch",
      "minor",
      "major",
    ]);
    expect(workflow.on?.workflow_dispatch?.inputs?.bootstrap?.type).toBe("boolean");
    expect(workflow.on?.workflow_dispatch?.inputs?.bootstrap?.default).toBe(false);

    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.concurrency).toEqual({
      group: "release-main",
      "cancel-in-progress": false,
    });

    const planJob = workflow.jobs?.plan;
    const verifyJob = workflow.jobs?.verify;
    const publishJob = workflow.jobs?.publish;
    expect(planJob).toBeDefined();
    expect(verifyJob).toBeDefined();
    expect(publishJob).toBeDefined();

    for (const job of [planJob, verifyJob, publishJob]) {
      expect(job?.if).toContain("github.repository == 'prathamdby/pr-agent'");
      expect(job?.if).toContain("github.ref == 'refs/heads/main'");
    }

    expect(planJob?.permissions).toEqual({ contents: "read" });
    expect(verifyJob?.permissions).toEqual({ contents: "read" });
    expect(publishJob?.permissions).toEqual({ contents: "write", packages: "write" });

    expect(verifyJob?.needs).toBe("plan");
    expect(publishJob?.needs).toEqual(["plan", "verify"]);
    expect(publishJob?.if).toContain("needs.plan.outputs.should_release == 'true'");
    expect(publishJob?.if).toContain("needs.plan.outputs.dry_run != 'true'");

    const planCheckout = planJob?.steps?.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(planCheckout?.with?.["fetch-depth"]).toBe(0);
    expect(planCheckout?.with?.["persist-credentials"]).toBe(false);

    const verifyCheckout = verifyJob?.steps?.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(verifyCheckout?.with?.["fetch-depth"]).toBe(0);
    expect(verifyCheckout?.with?.["persist-credentials"]).toBe(false);

    const uploadStep = verifyJob?.steps?.find((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    );
    const downloadStep = publishJob?.steps?.find((s) =>
      s.uses?.startsWith("actions/download-artifact@"),
    );
    expect(uploadStep?.with?.name).toBe("${{ steps.candidate.outputs.artifact_name }}");
    expect(downloadStep?.with?.name).toBe("${{ needs.verify.outputs.artifact_name }}");

    const releaseYamlText = fs.readFileSync(releasePath, "utf8");
    expect(releaseYamlText).toContain("scripts/release.mjs --resume-plan");
    expect(releaseYamlText).toContain('if [ "$PLAN_MODE" = "resume" ]; then');

    for (const job of Object.values(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!step.uses) continue;
        expect(step.uses, `action must be pinned by full commit SHA: ${step.uses}`).toMatch(
          /^[^@]+@[0-9a-f]{40}$/,
        );
      }
    }

    const ci = parseYaml(fs.readFileSync(CI_PATH, "utf8")) as {
      jobs?: {
        changes?: {
          permissions?: Record<string, string>;
          steps?: Array<{ id?: string; with?: { filters?: string } }>;
        };
      };
    };
    expect(ci.jobs?.changes?.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });
    const filterStep = ci.jobs?.changes?.steps?.find((s) => s.id === "filter");
    const filters = filterStep?.with?.filters ?? "";
    for (const relPath of [
      ".github/workflows/release.yml",
      "CHANGELOG.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
    ]) {
      expect(filters, `CI backend filter must include ${relPath}`).toContain(relPath);
    }
  });
});
