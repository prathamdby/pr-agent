import { lstat, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stripWorkspaceSymlinks } from "../src/prWorkspace/localPrWorkspace.ts";
import {
  assertContainedWorkspacePath,
  readRepositorySource,
} from "../src/prWorkspace/repositoryReader.ts";
import { createAskPathGate } from "../src/agent/ask/askSafety.ts";
import { createPathPolicy } from "../src/agent/tools/workspaceToolset.ts";
import {
  createWorkspaceVfs,
  isDeniedWorkspacePath,
  normalizeWorkspaceRelativePath,
  openCanonicalWorkspaceFile,
} from "../src/prWorkspace/workspaceVfs.ts";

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

    for (const kind of ["verification"] as const) {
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

  it("stripWorkspaceSymlinks removes nested and root .git symlinks while preserving real root .git directory", async () => {
    const root = await tempRoot("ws-strip-");
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "sub"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(root, "docs/ok.md"), "ok\n");
    await symlink("/etc/passwd", join(root, "docs/bad.md"));
    await symlink("/etc", join(root, "sub/.git"));
    await stripWorkspaceSymlinks(root);
    await expect(assertContainedWorkspacePath(root, "docs/ok.md")).resolves.toBe(
      join(root, "docs/ok.md"),
    );
    await expect(lstat(join(root, "docs/bad.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "sub/.git"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(root, ".git/HEAD"))).isFile()).toBe(true);

    const symlinkRoot = await tempRoot("ws-strip-root-git-link-");
    await symlink("/etc", join(symlinkRoot, ".git"));
    await stripWorkspaceSymlinks(symlinkRoot);
    await expect(lstat(join(symlinkRoot, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never unlocks sensitive files in investigation policy even when listed in PR changed paths", async () => {
    const root = await tempRoot("ws-sensitive-locked-");
    await mkdir(join(root, "secrets"), { recursive: true });
    await mkdir(join(root, ".aws"), { recursive: true });
    await mkdir(join(root, ".kube"), { recursive: true });
    await mkdir(join(root, ".docker"), { recursive: true });
    await writeFile(join(root, ".env"), "TOKEN=1\n");
    await writeFile(join(root, ".gitattributes"), "* text=auto\n");
    await writeFile(join(root, "secrets/key.ts"), "export const k = 1;\n");
    await writeFile(join(root, ".aws/credentials"), "[default]\n");
    await writeFile(join(root, ".kube/config"), "apiVersion: v1\n");
    await writeFile(join(root, ".docker/config.json"), "{}\n");
    await writeFile(join(root, "cert.p12"), "binary");
    await writeFile(join(root, "store.jks"), "binary");

    const sensitivePaths = [
      ".env",
      ".gitattributes",
      "secrets/key.ts",
      ".aws/credentials",
      ".kube/config",
      ".docker/config.json",
      "cert.p12",
      "store.jks",
    ];
    const gate = createAskPathGate();
    gate.addPaths(sensitivePaths);
    const policy = createPathPolicy(root, { kind: "investigation", gate });

    for (const path of sensitivePaths) {
      expect(policy.allows(path)).toBe(false);
      await expect(policy.allowsSearch(path)).resolves.toBe(false);
      await expect(policy.resolveRead(path)).rejects.toMatchObject({
        code: "ask.sensitive_path_blocked",
      });
    }
  });
});

describe("WorkspaceVFS", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function tempRoot(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  }

  it("blocks all unified segment-aware sensitive paths", () => {
    const denied = [
      ".git",
      ".git/config",
      "nested/.git/HEAD",
      "a/b/.gitattributes",
      ".gitattributes",
      ".gitmodules",
      ".git-credentials",
      ".env",
      ".env.local",
      ".env.production",
      ".envrc",
      "apps/api/.env.test",
      "secrets/db.json",
      "services/auth/secrets/key.ts",
      "secret/token.txt",
      "config/secrets.yaml",
      ".aws/credentials",
      "infra/.aws/config",
      ".kube/config",
      "deploy/.kube/cache/token",
      ".docker/config.json",
      "home/.docker/config.json",
      ".dockercfg",
      "certs/client.p12",
      "certs/truststore.jks",
      "certs/bundle.pfx",
      "certs/server.pem",
      "certs/private.key",
      "ssh/id_rsa",
      "ssh/id_ed25519",
      "ssh/id_ecdsa",
      ".npmrc",
      ".netrc",
      ".pypirc",
    ];
    for (const path of denied) {
      expect([path, isDeniedWorkspacePath(path)]).toEqual([path, true]);
    }

    const allowed = [
      "src/app.ts",
      "src/security/contracts.ts",
      "docs/environment.md",
      ".github/workflows/ci.yml",
      ".pr-agent/rules.mdc",
      "AGENTS.md",
      "src/secretHelper.ts",
    ];
    for (const path of allowed) {
      expect([path, isDeniedWorkspacePath(path)]).toEqual([path, false]);
    }
  });

  it("reads regular files with fd pinning, truncation, stat, and resolvePath", async () => {
    const root = await tempRoot("ws-vfs-");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/index.ts"), "export const x = 42;\n", "utf8");

    const vfs = createWorkspaceVfs({
      rootDir: root,
      maxFileBytes: 1024,
    });

    expect(vfs.resolvePath("src/index.ts")).toBe(join(root, "src/index.ts"));
    await expect(vfs.stat("src/index.ts")).resolves.toEqual({
      exists: true,
      isFile: true,
      isDirectory: false,
      byteLength: 21,
    });
    await expect(vfs.stat("src/missing.ts")).resolves.toEqual({
      exists: false,
      isFile: false,
      isDirectory: false,
      byteLength: 0,
    });

    const full = await vfs.readFile("src/index.ts");
    expect(full).toEqual({
      path: "src/index.ts",
      content: "export const x = 42;\n",
      byteLength: 21,
      truncated: false,
    });

    const partial = await vfs.readFile("src/index.ts", { maxBytes: 6 });
    expect(partial).toEqual({
      path: "src/index.ts",
      content: "export",
      byteLength: 6,
      truncated: true,
    });
  });

  it("rejects traversal, NUL/newline paths, symlinks, and canonical sensitive files", async () => {
    const root = await tempRoot("ws-vfs-deny-");
    const outside = await tempRoot("ws-vfs-out-");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "secrets"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".env"), "SECRET=1\n", "utf8");
    await writeFile(join(root, "secrets/token.ts"), "export const t = 'x';\n", "utf8");
    await writeFile(join(root, ".git/config"), "[core]\n", "utf8");
    await writeFile(join(outside, "outside.txt"), "leaked\n", "utf8");
    await symlink(join(outside, "outside.txt"), join(root, "src/escape.ts"));
    await symlink(join(root, ".env"), join(root, "src/env-link.ts"));
    await symlink(outside, join(root, "escape-dir"));

    const vfs = createWorkspaceVfs({
      rootDir: root,
      maxFileBytes: 1024,
      deniedPathPatterns: ["custom/blocked/**"],
    });

    await expect(vfs.readFile("../outside.txt")).rejects.toMatchObject({
      code: "pr_workspace.path_traversal",
    });
    await expect(vfs.readFile("/etc/passwd")).rejects.toMatchObject({
      code: "pr_workspace.path_traversal",
    });
    await expect(vfs.readFile("src/a\nb.ts")).rejects.toMatchObject({
      code: "pr_workspace.path_traversal",
    });
    await expect(vfs.readFile("src\\..\\outside.txt")).rejects.toMatchObject({
      code: "pr_workspace.path_traversal",
    });
    await expect(vfs.readFile(".env")).rejects.toMatchObject({
      code: "pr_workspace.sensitive_path",
    });
    await expect(vfs.readFile("secrets/token.ts")).rejects.toMatchObject({
      code: "pr_workspace.sensitive_path",
    });
    await expect(vfs.readFile(".git/config")).rejects.toMatchObject({
      code: "pr_workspace.sensitive_path",
    });
    await expect(vfs.readFile("custom/blocked/file.ts")).rejects.toMatchObject({
      code: "pr_workspace.sensitive_path",
    });
    await expect(vfs.readFile("src/escape.ts")).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });
    await expect(vfs.readFile("src/env-link.ts")).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });
    await expect(vfs.readFile("escape-dir/outside.txt")).rejects.toMatchObject({
      code: "pr_workspace.symlink_escape",
    });

    const symlinkPermissive = createWorkspaceVfs({
      rootDir: root,
      allowSymlinks: true,
      maxFileBytes: 1024,
    });
    await expect(symlinkPermissive.readFile("src/env-link.ts")).rejects.toMatchObject({
      code: "pr_workspace.sensitive_path",
    });
  });

  it("preserves literal backslash filenames on POSIX and honors AbortSignal", async () => {
    const root = await tempRoot("ws-vfs-bs-");
    await writeFile(join(root, "back\\slash"), "ok\n", "utf8");
    expect(normalizeWorkspaceRelativePath("back\\slash")).toBe("back\\slash");

    const opened = await openCanonicalWorkspaceFile({
      rootDir: root,
      relativePath: "back\\slash",
    });
    expect(opened?.canonicalRelativePath).toBe("back\\slash");
    await opened?.handle.close();

    const controller = new AbortController();
    controller.abort();
    const vfs = createWorkspaceVfs({ rootDir: root, maxFileBytes: 1024 });
    await expect(vfs.readFile("back\\slash", { signal: controller.signal })).rejects.toMatchObject({
      code: "agent_work.execution_aborted",
    });
  });
});
