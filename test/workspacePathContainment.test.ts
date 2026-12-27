import { lstat, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stripWorkspaceSymlinks } from "../src/prWorkspace/localPrWorkspace.ts";
import {
  assertContainedWorkspacePath,
  readRepositorySource,
} from "../src/prWorkspace/repositoryReader.ts";
import { createPathPolicy } from "../src/agent/tools/workspaceToolset.ts";

describe("workspace path containment", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function tempRoot(prefix: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  }

  it("allows ordinary files inside the root", async () => {
    const root = await tempRoot("ws-contain-");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/app.ts"), "export {};\n");
    const full = await assertContainedWorkspacePath(root, "src/app.ts");
    expect(full).toBe(join(root, "src/app.ts"));
  });

  it("rejects absolute symlink escapes", async () => {
    const root = await tempRoot("ws-contain-");
    const outside = await tempRoot("ws-outside-");
    await writeFile(join(outside, "secret.env"), "TOKEN=leak\n");
    await mkdir(join(root, "docs"), { recursive: true });
    await symlink(join(outside, "secret.env"), join(root, "docs/notes.md"));

    await expect(assertContainedWorkspacePath(root, "docs/notes.md")).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });
  });

  it("rejects relative symlink escapes to a sibling credential file", async () => {
    const parent = await tempRoot("ws-parent-");
    const root = join(parent, "checkout");
    await mkdir(root, { recursive: true });
    await writeFile(join(parent, "git-token"), "ghs_INSTALLATION_TOKEN_TESTVALUE0123456789");
    await symlink("../git-token", join(root, "notes.md"));

    await expect(assertContainedWorkspacePath(root, "notes.md")).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });
  });

  it("rejects search paths through outside and control-path symlinks", async () => {
    const root = await tempRoot("ws-search-policy-");
    const outside = await tempRoot("ws-search-outside-");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/safe.ts"), "export {};\n");
    await writeFile(join(root, "package.json"), "{}\n");
    await writeFile(join(outside, "secret.env"), "TOKEN=leak\n");
    await symlink(join(outside, "secret.env"), join(root, "docs/escape.ts"));
    await symlink("../package.json", join(root, "docs/control.ts"));

    for (const kind of ["verification", "triage"] as const) {
      const policy = createPathPolicy(root, { kind });
      expect(policy.allows("src/safe.ts")).toBe(true);
      expect(policy.allows("package.json")).toBe(false);
      expect(policy.allows(".github/workflows/ci.yml")).toBe(false);
      await expect(policy.allowsSearch("src/safe.ts")).resolves.toBe(true);
      await expect(policy.allowsSearch("docs/escape.ts")).resolves.toBe(false);
      await expect(policy.allowsSearch("docs/control.ts")).resolves.toBe(false);
    }
  });

  it("retries search root resolution after a transient failure", async () => {
    const parent = await tempRoot("ws-search-recovery-");
    const root = join(parent, "checkout");
    const policy = createPathPolicy(root, { kind: "verification" });
    await expect(policy.allowsSearch("src/safe.ts")).rejects.toThrow();

    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/safe.ts"), "export {};\n");
    await expect(policy.allowsSearch("src/safe.ts")).resolves.toBe(true);
  });

  it("allows narrowly scoped verification control reads without weakening sensitive or symlink blocks", async () => {
    const root = await tempRoot("ws-verify-control-");
    await mkdir(join(root, ".github", "workflows"), { recursive: true });
    await mkdir(join(root, "services", "api"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, ".github/workflows/ci.yml"), "name: ci\n");
    await writeFile(join(root, ".github/workflows/deploy.yaml"), "name: deploy\n");
    await writeFile(join(root, ".github/workflows/unrelated.yml"), "name: unrelated\n");
    await writeFile(join(root, "Dockerfile"), "FROM node:24\n");
    await writeFile(join(root, "services/api/Dockerfile.prod"), "FROM node:24\n");
    await writeFile(join(root, "Dockerfile.key"), "SECRET=1\n");
    await writeFile(join(root, ".env"), "SECRET=1\n");
    await writeFile(join(root, "package.json"), "{}\n");
    await symlink("../.github/workflows/ci.yml", join(root, "docs/wf-link.yml"));

    const allowedControlPaths = new Set([
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yaml",
      "Dockerfile",
      "services/api/Dockerfile.prod",
      "Dockerfile.key",
      ".env",
      "package.json",
    ]);
    const policy = createPathPolicy(root, {
      kind: "verification",
      allowedControlPaths,
    });

    expect(policy.allows(".github/workflows/ci.yml")).toBe(true);
    expect(policy.allows(".github/workflows/deploy.yaml")).toBe(true);
    expect(policy.allows("Dockerfile")).toBe(true);
    expect(policy.allows("services/api/Dockerfile.prod")).toBe(true);
    await expect(policy.allowsSearch(".github/workflows/ci.yml")).resolves.toBe(true);
    await expect(policy.allowsSearch(".github/workflows/deploy.yaml")).resolves.toBe(true);
    await expect(policy.allowsSearch("Dockerfile")).resolves.toBe(true);
    await expect(policy.allowsSearch("services/api/Dockerfile.prod")).resolves.toBe(true);

    expect(policy.allows(".github/workflows/unrelated.yml")).toBe(false);
    expect(policy.allows("package.json")).toBe(false);
    expect(policy.allows(".env")).toBe(false);
    expect(policy.allows("Dockerfile.key")).toBe(false);
    expect(policy.allows("Dockerfile.jsonc")).toBe(false);
    expect(policy.allows("dir/Dockerfile.settings.JSONC")).toBe(false);
    await expect(policy.allowsSearch(".github/workflows/unrelated.yml")).resolves.toBe(false);
    await expect(policy.allowsSearch("package.json")).resolves.toBe(false);
    await expect(policy.allowsSearch(".env")).resolves.toBe(false);
    await expect(policy.allowsSearch("Dockerfile.key")).resolves.toBe(false);
    const jsoncPolicy = createPathPolicy(root, {
      kind: "verification",
      allowedControlPaths: new Set(["Dockerfile.jsonc", "dir/Dockerfile.settings.JSONC"]),
    });
    expect(jsoncPolicy.allows("Dockerfile.jsonc")).toBe(false);
    expect(jsoncPolicy.allows("dir/Dockerfile.settings.JSONC")).toBe(false);
    await expect(policy.allowsSearch("docs/wf-link.yml")).resolves.toBe(false);
    await expect(policy.resolveRead("docs/wf-link.yml")).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });

    const triage = createPathPolicy(root, { kind: "triage" });
    expect(triage.allows(".github/workflows/ci.yml")).toBe(false);
    expect(triage.allows("Dockerfile")).toBe(false);
    await expect(triage.allowsSearch(".github/workflows/ci.yml")).resolves.toBe(false);
    await expect(triage.allowsSearch("Dockerfile")).resolves.toBe(false);
  });

  it("readRepositorySource reads contained files and returns null for missing files", async () => {
    const root = await tempRoot("ws-read-source-");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/app.ts"), "export const value = 1;\n");
    await expect(readRepositorySource(root, "src/app.ts", 1024)).resolves.toBe(
      "export const value = 1;\n",
    );
    await expect(readRepositorySource(root, "src/missing.ts", 1024)).resolves.toBeNull();
  });

  it("readRepositorySource rejects path traversal and absolute paths", async () => {
    const root = await tempRoot("ws-read-traversal-");
    await expect(readRepositorySource(root, "../outside.txt", 1024)).rejects.toMatchObject({
      code: "pr_workspace.path_traversal",
    });
    await expect(readRepositorySource(root, "/etc/passwd", 1024)).rejects.toMatchObject({
      code: "pr_workspace.path_traversal",
    });
  });

  it("readRepositorySource rejects direct and ancestor symlink escapes", async () => {
    const root = await tempRoot("ws-read-symlink-");
    const outside = await tempRoot("ws-read-outside-");
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(outside, "secret.env"), "TOKEN=leak\n");
    await symlink(join(outside, "secret.env"), join(root, "docs/direct.md"));
    await symlink(outside, join(root, "escape-dir"));

    await expect(readRepositorySource(root, "docs/direct.md", 1024)).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });
    await expect(readRepositorySource(root, "escape-dir/secret.env", 1024)).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });
  });

  it("stripWorkspaceSymlinks removes links and leaves regular files", async () => {
    const root = await tempRoot("ws-strip-");
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs/ok.md"), "ok\n");
    await symlink("/etc/passwd", join(root, "docs/bad.md"));
    await stripWorkspaceSymlinks(root);
    await expect(assertContainedWorkspacePath(root, "docs/ok.md")).resolves.toBe(
      join(root, "docs/ok.md"),
    );
    await expect(lstat(join(root, "docs/bad.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
