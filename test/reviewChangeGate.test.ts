import { describe, expect, it } from "vitest";
import {
  evaluateTrivialChangeExemption,
  isDocsOnlyPath,
} from "../src/review/run/reviewRunSetup.ts";

describe("isDocsOnlyPath", () => {
  it("accepts root markdown docs and docs/*.md paths", () => {
    expect(isDocsOnlyPath("README.md")).toBe(true);
    expect(isDocsOnlyPath("docs/configuration.md")).toBe(true);
    expect(isDocsOnlyPath("CHANGELOG.md")).toBe(true);
    expect(isDocsOnlyPath("LICENSE")).toBe(true);
  });

  it("rejects non-root README/LICENSE/CHANGELOG, .github/**, and .mdx", () => {
    expect(isDocsOnlyPath("packages/app/README.md")).toBe(false);
    expect(isDocsOnlyPath("src/LICENSE")).toBe(false);
    expect(isDocsOnlyPath("sub/CHANGELOG.md")).toBe(false);
    expect(isDocsOnlyPath(".github/CONTRIBUTING.md")).toBe(false);
    expect(isDocsOnlyPath("docs/reference.mdx")).toBe(false);
  });

  it("rejects code and config paths", () => {
    expect(isDocsOnlyPath(".env.example")).toBe(false);
    expect(isDocsOnlyPath("src/index.ts")).toBe(false);
    expect(isDocsOnlyPath("src/notes.md")).toBe(false);
    expect(isDocsOnlyPath(".github/workflows/ci.yml")).toBe(false);
    expect(isDocsOnlyPath("package.json")).toBe(false);
    expect(isDocsOnlyPath("AGENTS.md")).toBe(false);
    expect(isDocsOnlyPath("CLAUDE.md")).toBe(false);
    expect(isDocsOnlyPath(".pr-agent/tone.mdc")).toBe(false);
  });

  it("rejects readme/license/changelog basename prefix on code files", () => {
    expect(isDocsOnlyPath("README.ts")).toBe(false);
    expect(isDocsOnlyPath("license-check.sh")).toBe(false);
    expect(isDocsOnlyPath("changelog-generator.js")).toBe(false);
  });

  it("rejects non-documentation files under docs/", () => {
    expect(isDocsOnlyPath("docs/run.sh")).toBe(false);
    expect(isDocsOnlyPath("docs/snippets/helper.ts")).toBe(false);
  });

  it("accepts .md under docs/ and rejects .mdx", () => {
    expect(isDocsOnlyPath("docs/guide.md")).toBe(true);
    expect(isDocsOnlyPath("docs/reference.mdx")).toBe(false);
  });
});

describe("evaluateTrivialChangeExemption", () => {
  it("exempts when all files are added or modified docs-only", () => {
    expect(
      evaluateTrivialChangeExemption({
        files: [
          { filename: "README.md", status: "modified", previousFilename: null },
          { filename: "docs/guide.md", status: "added", previousFilename: null },
        ],
        truncated: false,
      }),
    ).toEqual({ exempt: true });
  });

  it("rejects renamed, removed, copied, or non-null previousFilename docs files", () => {
    expect(
      evaluateTrivialChangeExemption({
        files: [{ filename: "README.md", status: "renamed", previousFilename: "src/auth.ts" }],
        truncated: false,
      }),
    ).toEqual({ exempt: false, reason: "not_docs_only" });
    expect(
      evaluateTrivialChangeExemption({
        files: [{ filename: "README.md", status: "removed", previousFilename: null }],
        truncated: false,
      }),
    ).toEqual({ exempt: false, reason: "not_docs_only" });
    expect(
      evaluateTrivialChangeExemption({
        files: [{ filename: "README.md", status: "copied", previousFilename: null }],
        truncated: false,
      }),
    ).toEqual({ exempt: false, reason: "not_docs_only" });
    expect(
      evaluateTrivialChangeExemption({
        files: [{ filename: "README.md", status: "modified", previousFilename: "OLD.md" }],
        truncated: false,
      }),
    ).toEqual({ exempt: false, reason: "not_docs_only" });
  });

  it("rejects truncated change sets", () => {
    expect(
      evaluateTrivialChangeExemption({
        files: [{ filename: "README.md", status: "modified", previousFilename: null }],
        truncated: true,
      }),
    ).toEqual({ exempt: false, reason: "truncated" });
  });

  it("rejects mixed docs and code", () => {
    expect(
      evaluateTrivialChangeExemption({
        files: [
          { filename: "README.md", status: "modified", previousFilename: null },
          { filename: "src/main.ts", status: "modified", previousFilename: null },
        ],
        truncated: false,
      }).exempt,
    ).toBe(false);
  });
});
