import { createWritableRepositoryReader } from "../src/prWorkspace/repositoryReader.ts";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toolExecutionMode } from "../src/agent/runtime/types.ts";
import {
  buildTriageWorkspaceTools,
  createTriageWorkspaceToolState,
} from "../src/agent/triage/triageRun.ts";
import type { WritablePrCheckout } from "../src/prWorkspace/writablePrCheckout.ts";
import type { BotFindingThread } from "../src/review/run/reviewPriorFeedback.ts";
import { MAX_TRIAGE_FIXES_PER_RUN } from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";

const exec = promisify(execFile);

function findingThread(overrides: Partial<BotFindingThread> = {}): BotFindingThread {
  return {
    rootCommentId: 101,
    lens: "review",
    path: "src/app.ts",
    line: 1,
    severity: "P1",
    titleSnippet: "P1 · bug",
    humanReplies: [],
    threadUrl: "https://example.test/thread/101",
    ...overrides,
  };
}

function mockCheckout(dir: string, commitImpl?: WritablePrCheckout["commit"]): WritablePrCheckout {
  return {
    dir,
    reader: createWritableRepositoryReader(dir),
    headRef: "feature",
    baseSha: "a".repeat(40),
    commit:
      commitImpl ??
      (async ({ files, subject }) => ({
        sha: "b".repeat(40),
        diff: `diff for ${files.join(",")} (${subject})`,
      })),
    push: async () => {},
    listCommittedShas: () => [],
    listCommittedDetails: () => [],
  };
}

async function initCheckout(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "triage-ws-tools-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await exec("git", ["init"], { cwd: root });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await exec("git", ["config", "user.name", "Test"], { cwd: root });
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-m", "seed"], { cwd: root });
  return root;
}

describe("buildTriageWorkspaceTools", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function setup(params?: {
    files?: Readonly<Record<string, string>>;
    inventory?: readonly BotFindingThread[];
    commit?: WritablePrCheckout["commit"];
  }) {
    const root = await initCheckout(
      params?.files ?? {
        "src/app.ts": "const value = 1;\n",
        "package.json": '{"name":"app"}\n',
      },
    );
    roots.push(root);
    const inventory = params?.inventory ?? [findingThread()];
    const state = createTriageWorkspaceToolState();
    const { executors } = buildTriageWorkspaceTools({
      cfg: makeTestConfig(),
      checkout: mockCheckout(root, params?.commit),
      inventory,
      state,
    });
    return { root, executors, state, inventory };
  }

  it("returns a unified diff for an edited workspace path", async () => {
    const { executors } = await setup();
    await expect(executors.getWorkspaceDiff({ path: "src/app.ts" })).resolves.toEqual({
      path: "src/app.ts",
      availability: "unchanged",
      reason: "matches_head",
      diff: "",
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: "const value = 1;",
      newText: "const value = 2;",
    });
    const out = await executors.getWorkspaceDiff({ path: "src/app.ts" });
    expect(out).toMatchObject({
      path: "src/app.ts",
      availability: "available",
      reason: null,
      diff: expect.stringContaining("const value = 2;"),
    });
    await executors.createWorkspaceFile({
      path: "docs/notes.md",
      content: "# n\n",
    });
    const created = await executors.getWorkspaceDiff({ path: "docs/notes.md" });
    expect(created).toMatchObject({
      path: "docs/notes.md",
      availability: "available",
      reason: null,
      diff: expect.stringContaining("# n"),
    });
  });

  it("blocks edit through a symlink escaping the checkout", async () => {
    const outside = await mkdtemp(join(tmpdir(), "triage-ws-outside-edit-"));
    roots.push(outside);
    await writeFile(join(outside, "secret.env"), "TOKEN=leak\n");
    const root = await initCheckout({ "src/app.ts": "export {};\n" });
    roots.push(root);
    await mkdir(join(root, "docs"), { recursive: true });
    await symlink(join(outside, "secret.env"), join(root, "docs/notes.md"));

    const { executors } = buildTriageWorkspaceTools({
      cfg: makeTestConfig(),
      checkout: mockCheckout(root),
      inventory: [findingThread({ path: "docs/notes.md" })],
      state: createTriageWorkspaceToolState(),
    });

    await expect(
      executors.editWorkspaceFile({
        path: "docs/notes.md",
        oldText: "TOKEN=leak",
        newText: "x",
      }),
    ).rejects.toMatchObject({ code: "triage.symlink_escape_blocked" });
  });

  it("rejects edit of files not in the finding inventory", async () => {
    const { executors } = await setup({
      files: {
        "src/app.ts": "const value = 1;\n",
        "src/util.ts": "export const util = 1;\n",
        "package.json": '{"name":"app"}\n',
      },
    });
    await expect(
      executors.editWorkspaceFile({
        path: "src/util.ts",
        oldText: "1",
        newText: "2",
      }),
    ).rejects.toMatchObject({ code: "triage.path_not_implicated" });
  });

  it("blocks edit of control-plane paths even when implicated", async () => {
    const { executors } = await setup({
      inventory: [findingThread({ path: "package.json" })],
    });
    await expect(
      executors.editWorkspaceFile({
        path: "package.json",
        oldText: '{"name":"app"}',
        newText: '{"name":"evil"}',
      }),
    ).rejects.toMatchObject({ code: "triage.control_path_blocked" });
  });

  it("rejects edit before the file has been read via readWorkspaceFile", async () => {
    const { executors } = await setup();
    await expect(
      executors.editWorkspaceFile({
        path: "src/app.ts",
        oldText: "const value = 1;",
        newText: "const value = 2;",
      }),
    ).rejects.toMatchObject({ code: "triage.file_not_read" });
  });

  it("does not authorize edit after a truncated line-window read", async () => {
    const { executors } = await setup({
      files: { "src/app.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
    });
    const out = (await executors.readWorkspaceFile({
      path: "src/app.ts",
      startLine: 1,
      maxLines: 1,
    })) as { truncated?: boolean };
    expect(out.truncated).toBe(true);
    await expect(
      executors.editWorkspaceFile({
        path: "src/app.ts",
        oldText: "const a = 1;",
        newText: "const a = 2;",
      }),
    ).rejects.toMatchObject({ code: "triage.file_not_read" });
  });

  it("rejects edit when the file changed on disk since it was last read", async () => {
    const { root, executors } = await setup();
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    await writeFile(join(root, "src/app.ts"), "const value = 1;\nconst external = true;\n");
    await expect(
      executors.editWorkspaceFile({
        path: "src/app.ts",
        oldText: "const value = 1;",
        newText: "const value = 2;",
      }),
    ).rejects.toMatchObject({ code: "triage.file_changed_since_read" });
  });

  it("rejects edit when oldText is missing", async () => {
    const { executors } = await setup();
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    await expect(
      executors.editWorkspaceFile({
        path: "src/app.ts",
        oldText: "does-not-exist",
        newText: "x",
      }),
    ).rejects.toMatchObject({ code: "triage.old_text_not_found" });
  });

  it("rejects edit when oldText matches more than once", async () => {
    const { executors } = await setup({
      files: {
        "src/app.ts": "const x = 1;\nconst y = 1;\n",
        "package.json": "{}\n",
      },
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    await expect(
      executors.editWorkspaceFile({
        path: "src/app.ts",
        oldText: "1",
        newText: "2",
      }),
    ).rejects.toMatchObject({ code: "triage.old_text_ambiguous" });
  });

  it("edits an implicated file when oldText is unique", async () => {
    const { root, executors } = await setup();
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    const out = await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: "const value = 1;",
      newText: "const value = 2;",
    });
    expect(out).toEqual({ ok: true, path: "src/app.ts" });
    expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe("const value = 2;\n");
  });

  it("inserts replacement strings with dollar sequences literally", async () => {
    const { root, executors } = await setup({
      files: { "src/app.ts": 'const msg = "OLD";\n' },
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    const newText = 'const msg = "$1 $$ $& $` $\'";';
    const out = await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: 'const msg = "OLD";',
      newText,
    });
    expect(out).toEqual({ ok: true, path: "src/app.ts" });
    expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe(`${newText}\n`);
  });

  it("edits a CRLF file with the normalized text the model saw, preserving CRLF", async () => {
    const { root, executors } = await setup({
      files: { "src/app.ts": "const value = 1;\r\nconst other = 3;\r\n" },
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    const out = await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: "const value = 1;\nconst other = 3;",
      newText: "const value = 2;\nconst other = 3;",
    });
    expect(out).toEqual({ ok: true, path: "src/app.ts" });
    expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe(
      "const value = 2;\r\nconst other = 3;\r\n",
    );
  });

  it("keeps LF-only lines in a mixed-ending file untouched by the edit", async () => {
    const { root, executors } = await setup({
      files: { "src/app.ts": "alpha\r\nbeta\ngamma\r\n" },
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    const out = await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: "alpha\nbeta",
      newText: "alpha\nBETA",
    });
    expect(out).toEqual({ ok: true, path: "src/app.ts" });
    expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe("alpha\r\nBETA\ngamma\r\n");
  });

  it("does not double the carriage return when newText already uses CRLF", async () => {
    const { root, executors } = await setup({
      files: { "src/app.ts": "alpha\r\nbeta\r\ngamma\r\n" },
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    const out = await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: "alpha\nbeta",
      newText: "alpha\r\none\r\ntwo",
    });
    expect(out).toEqual({ ok: true, path: "src/app.ts" });
    const written = await readFile(join(root, "src/app.ts"), "utf8");
    expect(written).toBe("alpha\r\none\r\ntwo\r\ngamma\r\n");
    expect(written).not.toContain("\r\r\n");
  });

  it("edits a BOM file with the normalized text the model saw, preserving the BOM", async () => {
    const { root, executors } = await setup({
      files: { "src/app.ts": "\uFEFFconst value = 1;\n" },
    });
    await executors.readWorkspaceFile({ path: "src/app.ts" });
    const out = await executors.editWorkspaceFile({
      path: "src/app.ts",
      oldText: "const value = 1;",
      newText: "const value = 2;",
    });
    expect(out).toEqual({ ok: true, path: "src/app.ts" });
    expect(await readFile(join(root, "src/app.ts"), "utf8")).toBe("\uFEFFconst value = 2;\n");
  });

  it("keeps workflow and Dockerfile read, search, edit, and create blocked for triage", async () => {
    const { executors } = await setup({
      files: {
        "src/app.ts": "const value = 1;\n",
        ".github/workflows/ci.yml": "name: triage-secret-needle\n",
        Dockerfile: "FROM node:24 # triage-secret-needle\n",
      },
      inventory: [
        findingThread({ rootCommentId: 101, path: ".github/workflows/ci.yml" }),
        findingThread({ rootCommentId: 102, path: "Dockerfile" }),
      ],
    });
    await expect(
      executors.readWorkspaceFile({ path: ".github/workflows/ci.yml" }),
    ).rejects.toMatchObject({ code: "triage.sensitive_path_blocked" });
    await expect(executors.readWorkspaceFile({ path: "Dockerfile" })).rejects.toMatchObject({
      code: "triage.sensitive_path_blocked",
    });
    await expect(
      executors.searchWorkspace({ query: "triage-secret-needle" }),
    ).resolves.toMatchObject({ matches: [], filtered: true });
    await expect(
      executors.editWorkspaceFile({
        path: ".github/workflows/ci.yml",
        oldText: "name: triage-secret-needle",
        newText: "name: changed",
      }),
    ).rejects.toMatchObject({ code: "triage.control_path_blocked" });
    await expect(
      executors.editWorkspaceFile({
        path: "Dockerfile",
        oldText: "FROM node:24",
        newText: "FROM node:22",
      }),
    ).rejects.toMatchObject({ code: "triage.control_path_blocked" });
  });

  it("blocks create of control-plane workflow files", async () => {
    const { executors } = await setup();
    await expect(
      executors.createWorkspaceFile({
        path: ".github/workflows/evil.yml",
        content: "name: evil\n",
      }),
    ).rejects.toMatchObject({ code: "triage.control_path_blocked" });
  });

  it("rejects create of non-safe, non-control new files", async () => {
    const { executors } = await setup();
    await expect(
      executors.createWorkspaceFile({
        path: "src/helper.ts",
        content: "export {};\n",
      }),
    ).rejects.toMatchObject({ code: "triage.unsafe_new_file_blocked" });
  });

  it("creates a safe new file and rejects a duplicate create", async () => {
    const { root, executors } = await setup();
    const out = await executors.createWorkspaceFile({
      path: "docs/notes.md",
      content: "# n\n",
    });
    expect(out).toEqual({ ok: true, path: "docs/notes.md" });
    expect(await readFile(join(root, "docs/notes.md"), "utf8")).toBe("# n\n");

    await expect(
      executors.createWorkspaceFile({
        path: "docs/notes.md",
        content: "x",
      }),
    ).rejects.toMatchObject({ code: "triage.path_exists" });
  });

  it("rejects commitFix for an unknown inventory thread", async () => {
    const { executors } = await setup();
    await expect(
      executors.commitFix({
        threadRootCommentId: 999,
        files: ["src/app.ts"],
        subject: "fix: unknown thread",
      }),
    ).rejects.toMatchObject({ code: "triage.unknown_thread" });
  });

  it("rejects commitFix staging files not in the finding inventory", async () => {
    const commit = vi.fn(async () => ({ sha: "c".repeat(40), diff: "d" }));
    const { executors } = await setup({
      files: {
        "src/app.ts": "const value = 1;\n",
        "src/util.ts": "export const util = 1;\n",
        "package.json": '{"name":"app"}\n',
      },
      commit,
    });
    await expect(
      executors.commitFix({
        threadRootCommentId: 101,
        files: ["src/util.ts"],
        subject: "fix: un-implicated",
      }),
    ).rejects.toMatchObject({ code: "triage.path_not_implicated" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects duplicate commitFix for the same thread", async () => {
    const commit = vi.fn(async () => ({ sha: "c".repeat(40), diff: "d" }));
    const { executors, state } = await setup({ commit });
    await executors.commitFix({
      threadRootCommentId: 101,
      files: ["src/app.ts"],
      subject: "fix: once",
    });
    expect(state.commitByThreadRootCommentId.get(101)).toBe("c".repeat(40));

    await expect(
      executors.commitFix({
        threadRootCommentId: 101,
        files: ["src/app.ts"],
        subject: "fix: twice",
      }),
    ).rejects.toMatchObject({ code: "triage.commit_fix_duplicate" });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("rejects commitFix after the per-run fix budget is exhausted", async () => {
    const commit = vi.fn(async () => ({ sha: "d".repeat(40), diff: "d" }));
    const inventory = Array.from({ length: MAX_TRIAGE_FIXES_PER_RUN + 1 }, (_, i) =>
      findingThread({ rootCommentId: i + 1, path: "src/app.ts" }),
    );
    const { executors, state } = await setup({ inventory, commit });
    for (let i = 1; i <= MAX_TRIAGE_FIXES_PER_RUN; i++) {
      state.commitByThreadRootCommentId.set(i, "e".repeat(40));
    }

    await expect(
      executors.commitFix({
        threadRootCommentId: MAX_TRIAGE_FIXES_PER_RUN + 1,
        files: ["src/app.ts"],
        subject: "fix: over budget",
      }),
    ).rejects.toMatchObject({ code: "triage.fix_budget_reached" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("commitFix returns checkout sha and records the thread mapping", async () => {
    const commit = vi.fn(async ({ files, subject }) => ({
      sha: "f".repeat(40),
      diff: `files=${files.join("|")} subject=${subject}`,
    }));
    const { executors, state } = await setup({ commit });
    const out = await executors.commitFix({
      threadRootCommentId: 101,
      files: ["src/app.ts"],
      subject: "fix: app value",
      body: ["unique oldText match"],
    });
    expect(out).toEqual({
      sha: "f".repeat(40),
      diff: "files=src/app.ts subject=fix: app value",
    });
    expect(state.commitByThreadRootCommentId.get(101)).toBe("f".repeat(40));
    expect(commit).toHaveBeenCalledWith({
      files: ["src/app.ts"],
      subject: "fix: app value",
      body: ["unique oldText match"],
    });
  });

  it("records commitFix errors on workspace state and rethrows", async () => {
    const commit = vi.fn(async () => {
      throw new Error("disk full");
    });
    const { executors, state } = await setup({ commit });
    await expect(
      executors.commitFix({
        threadRootCommentId: 101,
        files: ["src/app.ts"],
        subject: "fix: boom",
      }),
    ).rejects.toThrow("disk full");
    expect(state.commitErrors).toEqual([{ threadRootCommentId: 101, error: "disk full" }]);
    expect(state.commitByThreadRootCommentId.size).toBe(0);
  });

  it("keeps triage edit, create, and commit tools sequential and leaves reads unset", async () => {
    await setup();
    expect(toolExecutionMode("editWorkspaceFile")).toBe("sequential");
    expect(toolExecutionMode("createWorkspaceFile")).toBe("sequential");
    expect(toolExecutionMode("commitFix")).toBe("sequential");
    expect(toolExecutionMode("readWorkspaceFile")).toBeUndefined();
    expect(toolExecutionMode("searchWorkspace")).toBeUndefined();
    expect(toolExecutionMode("getWorkspaceDiff")).toBeUndefined();
  });
});
