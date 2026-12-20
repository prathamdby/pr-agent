import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = join(ROOT, "site");
const SCRIPT = join(ROOT, "scripts", "check-site-design.mjs");
const BASELINE = join(ROOT, "scripts", "baselines", "site-design-baseline.json");
const EXCLUDED = new Set(["node_modules", "dist", ".ssr", ".tanstack", ".vercel", ".output"]);

const fixtures: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "site-design-check-"));
  fixtures.push(root);
  cpSync(SITE, join(root, "site"), {
    recursive: true,
    filter: (source) => {
      const rel = relative(SITE, source);
      if (rel === "") return true;
      const top = rel.split(sep)[0] ?? "";
      return !EXCLUDED.has(top) && !rel.endsWith(".tsbuildinfo");
    },
  });
  mkdirSync(join(root, "scripts", "baselines"), { recursive: true });
  copyFileSync(BASELINE, join(root, "scripts", "baselines", "site-design-baseline.json"));
  return root;
}

function runCheck(root: string, extra: string[] = [], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root, ...extra], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
}

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("site design check", () => {
  it("passes on the current tree", () => {
    const result = runCheck(fixture());
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Site design check passed.");
  });

  it("flags responsive object-form StyleX values", () => {
    const root = fixture();
    writeFileSync(
      join(root, "site", "components", "planted.tsx"),
      `import * as stylex from "@stylexjs/stylex";

export const styles = stylex.create({
  box: {
    padding: { default: "7px", "@media (width >= 40rem)": "9px" },
    fontSize: { default: "18px" },
    lineHeight: { default: "1.33" },
    boxShadow: { default: "0 0 0 1px #000" },
  },
});
`,
    );
    const result = runCheck(root);
    expect(result.status).toBe(1);
    for (const rule of [
      "non-token-spacing",
      "arbitrary-type-size",
      "line-height-precision",
      "raw-box-shadow",
    ]) {
      expect(result.stdout).toContain(`FAIL ${rule}`);
    }
  });

  it("flags shadow recipe reads in global CSS", () => {
    const root = fixture();
    appendFileSync(
      join(root, "site", "app", "globals.css"),
      "\n.planted-shadow {\n  box-shadow: var(--shadow-button);\n}\n",
    );
    const result = runCheck(root);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL shadow-var");
    expect(result.stdout).toContain("var(--shadow-button)");
  });

  it("refuses to bootstrap the baseline under CI", () => {
    const result = runCheck(fixture(), ["--bootstrap"], { ...process.env, CI: "true" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Refusing --bootstrap under CI=true");
  });
});
