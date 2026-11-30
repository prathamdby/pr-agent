import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { ENV, EXTERNAL_ENV } from "../src/settings/index.ts";

const ENV_EXAMPLE_PATH = path.join(process.cwd(), ".env.example");
const LOCK_PATH = path.join(process.cwd(), "package-lock.json");
const PACKAGE_JSON_PATH = path.join(process.cwd(), "package.json");

function parseEnvExampleKeys(content: string) {
  const keys: string[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    keys.push(trimmed.slice(0, eq).trim());
  }
  return ((pinnedReturn: string[]) => pinnedReturn)(keys);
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

  it("aube applies the registry install policy from the workspace root and from site", () => {
    const npmrc = fs.readFileSync(path.join(process.cwd(), ".npmrc"), "utf8");
    expect(npmrc).not.toMatch(/^min-release-age=/m);
    expect(npmrc).not.toMatch(/legacy-peer-deps/);
    const read = (key: string, cwd = process.cwd()) => {
      try {
        return execFileSync("aube", ["config", "get", key, "--workspace-root"], {
          cwd,
          encoding: "utf8",
        }).trim();
      } catch (error) {
        const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
        if (missing) {
          throw new Error("aube is not on PATH. Install it with scripts/install-aube.sh.", {
            cause: error,
          });
        }
        throw error;
      }
    };
    const site = path.join(process.cwd(), "site");
    expect(read("minimumReleaseAge")).toBe("10080");
    expect(read("minimumReleaseAgeExclude")).toBe("@tanstack/redact,@interfere/landmines");
    expect(read("autoInstallPeers")).toBe("false");
    expect(read("ignoreScripts")).toBe("true");
    expect(read("engineStrict")).toBe("true");
    expect(read("minimumReleaseAge", site)).toBe("10080");
    expect(read("autoInstallPeers", site)).toBe("false");
    expect(read("ignoreScripts", site)).toBe("true");
    expect(read("engineStrict", site)).toBe("true");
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
});
