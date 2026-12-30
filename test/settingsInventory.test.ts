import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
    expect(envValues.length).toBe(74);
    expect(envValues).toContain("REVIEW_TESTS_EVIDENCE");
    expect(envValues).toContain("REVIEW_CHECK_FAIL_SEVERITY");
    expect(envValues).toContain("STRICT_ROLE_SECRETS");
    expect(envValues).toContain("GIT_SANDBOX_MODE");
    expect(envValues).toContain("POSTHOG_CAPTURE_AI_CONTENT");
    expect(envValues).toContain("WORKER_HEALTH_HOST");
  });

  it("docs/features.md documents every FEATURE_* key", () => {
    const featuresDoc = fs.readFileSync(path.join(process.cwd(), "docs", "features.md"), "utf8");
    const featureKeys = Object.values(ENV).filter((key) => key.startsWith("FEATURE_"));
    expect(featureKeys.length).toBe(8);
    for (const key of featureKeys) {
      expect(featuresDoc.includes(key), `missing ${key} in docs/features.md`).toBe(true);
    }
  });

  it("docs/configuration.md tables cover every ENV and EXTERNAL_ENV key", () => {
    const configurationDoc = fs.readFileSync(
      path.join(process.cwd(), "docs", "configuration.md"),
      "utf8",
    );
    const tableRows = configurationDoc
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .join("\n");
    for (const key of [...Object.values(ENV), ...Object.values(EXTERNAL_ENV)]) {
      expect(
        new RegExp(`(?<![A-Z0-9_])${key}(?![A-Z0-9_])`).test(tableRows),
        `missing ${key} in docs/configuration.md tables; update scripts/surfaceRegistry.ts and run npm run gen:surfaces`,
      ).toBe(true);
    }
  });

  it("keeps site/lib/generatedRegistry.json narrow and aligned with ENV and EXTERNAL_ENV", () => {
    const projection = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "site", "lib", "generatedRegistry.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(projection).not.toHaveProperty("softwareVersion");
    expect(projection).not.toHaveProperty("version");
    const projectedFeatureKeys = (projection.features as Array<{ key: string }>).map(
      (entry) => entry.key,
    );
    expect(projectedFeatureKeys).toEqual(
      Object.values(ENV).filter((key) => key.startsWith("FEATURE_")),
    );
    expect(projection.externalProviderKeys).toEqual(Object.values(EXTERNAL_ENV));
  });

  it("validates generated region markers, key sets, and atomic writes in gen-surfaces", async () => {
    const genSurfacesUrl = pathToFileURL(
      path.join(process.cwd(), "scripts", "gen-surfaces.mjs"),
    ).href;
    const { assertExactSet, buildExpectedSurfaces, syncGeneratedSurfaces } = (await import(
      genSurfacesUrl
    )) as {
      assertExactSet: (
        label: string,
        actual: readonly string[],
        expected: readonly string[],
      ) => void;
      buildExpectedSurfaces: (
        rootDir?: string,
      ) => Array<{ relPath: string; absPath: string; content: string }>;
      syncGeneratedSurfaces: (
        rootDir?: string,
        opts?: { checkOnly?: boolean },
      ) => { expected: Array<{ relPath: string }>; drifted: string[] };
    };
    expect(() => assertExactSet("sample", ["A", "A"], ["A"])).toThrow(/duplicate key: A/);
    expect(() => assertExactSet("sample", ["A"], ["A", "B"])).toThrow(/missing=\[B\]/);
    expect(() => assertExactSet("sample", ["A", "C"], ["A"])).toThrow(/extra=\[C\]/);

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-surfaces-"));
    try {
      const docsDir = path.join(tempRoot, "docs");
      const siteLibDir = path.join(tempRoot, "site", "lib");
      const sitePublicDir = path.join(tempRoot, "site", "public");
      fs.mkdirSync(docsDir, { recursive: true });
      fs.mkdirSync(siteLibDir, { recursive: true });
      fs.mkdirSync(sitePublicDir, { recursive: true });
      for (const rel of ["package.json", ".node-version", ".npmrc", "site/package.json"]) {
        fs.copyFileSync(path.join(process.cwd(), rel), path.join(tempRoot, rel));
      }

      const configPath = path.join(docsDir, "configuration.md");
      const featuresPath = path.join(docsDir, "features.md");

      fs.writeFileSync(configPath, "no markers\n", "utf8");
      fs.writeFileSync(featuresPath, "", "utf8");
      expect(() => buildExpectedSurfaces(tempRoot)).toThrow(/missing start marker/);

      fs.writeFileSync(
        configPath,
        [
          "<!-- GENERATED:configuration-features:start -->",
          "<!-- GENERATED:configuration-features:start -->",
          "<!-- GENERATED:configuration-features:end -->",
        ].join("\n"),
        "utf8",
      );
      expect(() => buildExpectedSurfaces(tempRoot)).toThrow(/duplicate start marker/);

      fs.writeFileSync(
        configPath,
        [
          "<!-- GENERATED:configuration-features:end -->",
          "<!-- GENERATED:configuration-features:start -->",
        ].join("\n"),
        "utf8",
      );
      expect(() => buildExpectedSurfaces(tempRoot)).toThrow(/end marker before start marker/);

      fs.writeFileSync(
        configPath,
        [
          "<!-- GENERATED:configuration-features:start -->",
          "<!-- GENERATED:configuration-features:end -->",
          "<!-- GENERATED:configuration-required:start -->",
          "<!-- GENERATED:configuration-required:end -->",
          "<!-- GENERATED:configuration-tuning:start -->",
          "<!-- GENERATED:configuration-tuning:end -->",
          "<!-- GENERATED:configuration-external-secrets:start -->",
          "<!-- GENERATED:configuration-external-secrets:end -->",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        featuresPath,
        ["<!-- GENERATED:features-table:start -->", "<!-- GENERATED:features-table:end -->"].join(
          "\n",
        ),
        "utf8",
      );

      const first = syncGeneratedSurfaces(tempRoot, { checkOnly: false });
      expect(first.drifted).toEqual([
        ".env.example",
        "docs/configuration.md",
        "docs/features.md",
        "site/lib/generatedRegistry.json",
        "site/public/llms.txt",
      ]);
      expect(fs.existsSync(path.join(tempRoot, ".env.example"))).toBe(true);
      expect(fs.existsSync(path.join(siteLibDir, "generatedRegistry.json"))).toBe(true);
      expect(fs.existsSync(path.join(sitePublicDir, "llms.txt"))).toBe(true);
      expect(fs.readdirSync(tempRoot).some((entry) => entry.includes(".tmp-"))).toBe(false);
      expect(fs.readdirSync(docsDir).some((entry) => entry.includes(".tmp-"))).toBe(false);

      const second = syncGeneratedSurfaces(tempRoot, { checkOnly: true });
      expect(second.drifted).toEqual([]);

      fs.writeFileSync(
        path.join(siteLibDir, "generatedRegistry.json"),
        "<<<<<<< HEAD\n{bad",
        "utf8",
      );
      const recovered = syncGeneratedSurfaces(tempRoot, { checkOnly: false });
      expect(recovered.drifted).toEqual(["site/lib/generatedRegistry.json"]);
      expect(syncGeneratedSurfaces(tempRoot, { checkOnly: true }).drifted).toEqual([]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps the CI check job on npm run check:backend and preserves every check", () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
      scripts?: Record<string, string>;
    };
    const checkScript = pkg.scripts?.["check"];
    const backendScript = pkg.scripts?.["check:backend"];
    expect(typeof checkScript, "package.json must define the check script").toBe("string");
    expect(backendScript).toBe("node scripts/run-backend-checks.mjs");
    expect(checkScript).toBe("npm run check:backend && npm run check:site");
    const runner = fs.readFileSync(
      path.join(process.cwd(), "scripts/run-backend-checks.mjs"),
      "utf8",
    );
    for (const step of [
      "check:prod-deps",
      "check:code",
      "check:guards",
      "fuzz:ci",
      "test",
      "build",
    ]) {
      expect(runner, `check:backend runner must run ${step}`).toContain(`"${step}"`);
    }
    const workflow = parseYaml(fs.readFileSync(CI_PATH, "utf8")) as {
      jobs?: { check?: { steps?: { run?: string }[] }; site?: { steps?: { run?: string }[] } };
    };
    const runSteps = (workflow.jobs?.check?.steps ?? [])
      .map((step) => step.run)
      .filter((run): run is string => typeof run === "string");
    const installIndex = runSteps.indexOf("npm ci");
    expect(installIndex, "the CI check job must run npm ci").toBeGreaterThanOrEqual(0);
    expect(runSteps.slice(installIndex + 1)).toEqual(["npm run check:backend"]);
    expect(runSteps).not.toContain("npm run check:site");
    const siteSteps = (workflow.jobs?.site?.steps ?? [])
      .map((step) => step.run)
      .filter((run): run is string => typeof run === "string");
    for (const step of [
      "bun run check",
      "bun run lint",
      "bun run fmt:check",
      "bun run build",
      "bun run test",
      "node scripts/check-site-design.mjs",
    ]) {
      expect(siteSteps, "the site job must run the site checks from check:site").toContain(step);
    }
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

  it("npm applies the shared install policy from the repository root", () => {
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
  });

  it("the root lock covers only the root package and site stays a standalone Bun package", () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
      workspaces?: string[];
    };
    const lock = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
    const manifest = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
    expect(pkg.workspaces).toBeUndefined();
    expect(lock.packages[""]?.dependencies).toEqual(manifest.dependencies);
    expect(lock.packages[""]?.devDependencies).toEqual(manifest.devDependencies);
    expect(lock.packages.site).toBeUndefined();
    const site = JSON.parse(fs.readFileSync(path.join(process.cwd(), "site/package.json"), "utf8"));
    expect(site.workspaces).toBeUndefined();
    expect(site.packageManager).toBe("bun@1.5.0");
    expect(fs.existsSync(path.join(process.cwd(), "site/bun.lock"))).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), "site/package-lock.json"))).toBe(false);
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
