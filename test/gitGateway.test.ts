import { ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance as perfHooksPerformance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  clearGitGatewayCachesForTest,
  createGitGateway,
  execHardenedGitProcess,
  INHERITED_GIT_ENV_ALLOWLIST,
  parseGitSandboxMode,
  PINNED_GIT_CONFIG_ENTRIES,
  probeLandlockHelper,
  resolveAbsoluteGitBinary,
} from "../src/prWorkspace/gitGateway.ts";
import * as gitProcessModule from "../src/prWorkspace/gitProcess.ts";
import { runWorkspaceGit } from "../src/prWorkspace/repositoryReader.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function initFixtureRepo(dir: string): Promise<void> {
  await execFileAsync("git", ["init", dir]);
  await execFileAsync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  await execFileAsync("git", ["-C", dir, "config", "user.name", "Test"]);
  await writeFile(join(dir, "hello.txt"), "hello world\n", "utf8");
  await execFileAsync("git", ["-C", dir, "add", "hello.txt"]);
  await execFileAsync("git", ["-C", dir, "commit", "-m", "init"]);
}

describe("GitGateway", () => {
  const roots: string[] = [];

  afterEach(async () => {
    clearGitGatewayCachesForTest();
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  }

  it("pins all required security git config flags and strips caller attempts to override them", () => {
    const args = buildHardenedGitArgs([
      "-c",
      "core.fsmonitor=true",
      "-c",
      "protocol.file.allow=always",
      "-c",
      "diff.external=/bin/evil",
      "-c",
      "http.lowSpeedLimit=1000",
      "status",
    ]);

    for (const entry of PINNED_GIT_CONFIG_ENTRIES) {
      const idx = args.indexOf(entry);
      expect(idx).toBeGreaterThan(0);
      expect(args[idx - 1]).toBe("-c");
    }
    expect(args.slice(0, 2)).toEqual(["-c", "core.hooksPath=/dev/null"]);
    expect(args).not.toContain("core.fsmonitor=true");
    expect(args).not.toContain("protocol.file.allow=always");
    expect(args).not.toContain("diff.external=/bin/evil");
    expect(args).toContain("http.lowSpeedLimit=1000");
    expect(args.at(-1)).toBe("status");
  });

  it("strips GIT_EXEC_PATH and refuses extraEnv overrides of security env vars", () => {
    expect(INHERITED_GIT_ENV_ALLOWLIST).not.toContain("GIT_EXEC_PATH");
    const env = buildHardenedGitEnv({
      baseEnv: {
        PATH: "/usr/bin:/bin",
        GIT_EXEC_PATH: "/tmp/attacker-git-exec",
        SECRET_TOKEN: "should-not-leak",
      },
      extraEnv: {
        GIT_EXEC_PATH: "/tmp/override-exec",
        GIT_ALLOW_PROTOCOL: "file:ext:ssh",
        GIT_CONFIG_NOSYSTEM: "0",
        GIT_CONFIG_GLOBAL: "/tmp/evil.gitconfig",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "/bin/evil",
        GIT_CONFIG_PARAMETERS: "'core.fsmonitor=true'",
        GIT_ATTR_NOSYSTEM: "0",
        GIT_LFS_SKIP_SMUDGE: "0",
        GIT_TERMINAL_PROMPT: "1",
        GIT_NO_LAZY_FETCH: "0",
        LD_PRELOAD: "/tmp/evil.so",
        CUSTOM_SAFE_FLAG: "ok",
      },
      noLazyFetch: true,
    });

    expect(env.GIT_EXEC_PATH).toBeUndefined();
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe(devNull);
    expect(env.GIT_CONFIG_COUNT).toBe("0");
    expect(env.GIT_CONFIG_PARAMETERS).toBe("");
    expect(env.GIT_ATTR_NOSYSTEM).toBe("1");
    expect(env.GIT_LFS_SKIP_SMUDGE).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.CUSTOM_SAFE_FLAG).toBe("ok");
  });

  it("passes in-memory HTTP Basic auth scoped to the remote origin without askpass env", () => {
    const token = "ghs_gateway_secret_token";
    const env = buildHardenedGitEnv({
      baseEnv: { PATH: "/usr/bin:/bin" },
      noLazyFetch: false,
      httpAuth: { remoteUrl: "https://github.com/owner/repo.git", token },
    });
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    expect(env.GIT_CONFIG_VALUE_0).toBe(
      `Authorization: Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`,
    );
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(env.GIT_TOKEN_FILE).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).not.toContain(token);
  });

  it("resolves an absolute git binary path", () => {
    const bin = resolveAbsoluteGitBinary(process.env.PATH);
    expect(bin.startsWith("/")).toBe(true);
    expect(resolveAbsoluteGitBinary(process.env.PATH)).toBe(bin);
  });

  it("executes read-only subcommands and rejects mutating subcommands and forbidden flags", async () => {
    const repo = await tempDir("git-gw-repo-");
    await initFixtureRepo(repo);
    const gateway = createGitGateway({
      baseEnv: process.env,
      defaultSandboxMode: "off",
    });

    const rev = await gateway.exec({ cwd: repo, args: ["rev-parse", "HEAD"] });
    expect(rev.exitCode).toBe(0);
    expect(rev.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(rev.sandboxed).toBe(false);

    const grep = await gateway.exec({ cwd: repo, args: ["grep", "-nF", "hello"] });
    expect(grep.exitCode).toBe(0);
    expect(grep.stdout).toContain("hello.txt:1:hello world");

    for (const disallowed of [
      ["fetch", "origin"],
      ["push", "origin", "HEAD"],
      ["commit", "-m", "nope"],
      ["checkout", "HEAD"],
      ["config", "user.name", "evil"],
      ["remote", "add", "x", "https://example.invalid/x.git"],
      ["-c", "core.fsmonitor=true", "status"],
      ["--exec-path=/tmp", "status"],
      ["diff", "--output=/tmp/out", "HEAD"],
      ["grep", "--open-files-in-pager=sh", "-e", "hello"],
      ["grep", "--open-files-in-pager", "sh", "-e", "hello"],
      ["grep", "-O", "-e", "hello"],
      ["grep", "-Osh", "-e", "hello"],
      ["diff", "--ext-diff", "HEAD"],
      ["show", "--textconv", "HEAD"],
    ]) {
      await expect(gateway.exec({ cwd: repo, args: disallowed })).rejects.toMatchObject({
        code: "pr_workspace.git_failed",
      });
    }
  });

  it("enforces GIT_NO_LAZY_FETCH=1 on post-fetch reads in sparse mode too", async () => {
    const root = await tempDir("git-gw-sparse-env-");
    await initFixtureRepo(root);
    const gatewayEnvFull = buildHardenedGitEnv({
      baseEnv: { PATH: process.env.PATH },
      noLazyFetch: true,
    });
    expect(gatewayEnvFull.GIT_NO_LAZY_FETCH).toBe("1");

    const spy = vi.spyOn(gitProcessModule, "runGitProcess");
    try {
      await runWorkspaceGit(["ls-tree", "-r", "HEAD"], {
        cwd: root,
        timeoutMs: 5_000,
        checkoutMode: "sparse",
        sandboxMode: "off",
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const passedEnv = spy.mock.calls[0]?.[1]?.env;
      expect(passedEnv?.GIT_NO_LAZY_FETCH).toBe("1");
      expect(passedEnv?.GIT_ALLOW_PROTOCOL).toBe("https");
      expect(passedEnv?.GIT_CONFIG_COUNT).toBe("0");
      expect(passedEnv?.GIT_ATTR_NOSYSTEM).toBe("1");
      expect(passedEnv?.GIT_EXEC_PATH).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("handles GIT_SANDBOX_MODE strict, auto, off, and invalid values", async () => {
    expect(parseGitSandboxMode(undefined)).toBe("auto");
    expect(parseGitSandboxMode("auto")).toBe("auto");
    expect(parseGitSandboxMode("strict")).toBe("strict");
    expect(parseGitSandboxMode("off")).toBe("off");
    expect(() => parseGitSandboxMode("bogus")).toThrow(/GIT_SANDBOX_MODE/);

    const repo = await tempDir("git-gw-sandbox-modes-");
    await initFixtureRepo(repo);
    const missingHelper = join(repo, "missing-landlock-helper");

    const strictGateway = createGitGateway({
      baseEnv: process.env,
      defaultSandboxMode: "strict",
      landlockHelperPath: missingHelper,
    });
    await expect(strictGateway.exec({ cwd: repo, args: ["status"] })).rejects.toMatchObject({
      code: "pr_workspace.git_failed",
    });

    const autoGateway = createGitGateway({
      baseEnv: process.env,
      defaultSandboxMode: "auto",
      landlockHelperPath: missingHelper,
    });
    const autoResult = await autoGateway.exec({ cwd: repo, args: ["rev-parse", "HEAD"] });
    expect(autoResult.exitCode).toBe(0);
    expect(autoResult.sandboxed).toBe(false);
  });

  it("emits an --exec grant before read-only paths for explicit executables", async () => {
    const work = await tempDir("git-gw-exec-grant-");
    const repo = join(work, "repo");
    const helper = join(work, "fake-landlock-helper");
    const executable = join(work, "git-auth-helper");
    const log = join(work, "helper.log");
    await initFixtureRepo(repo);
    await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(helper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`, {
      mode: 0o755,
    });

    const outcome = await execHardenedGitProcess({
      args: ["version"],
      cwd: repo,
      baseEnv: process.env,
      noLazyFetch: true,
      timeoutMs: 5_000,
      maxBufferBytes: 4_096,
      sandboxMode: "strict",
      landlockHelperPath: helper,
      gitBinary: resolveAbsoluteGitBinary(process.env.PATH),
      execPaths: [executable],
      readOnlyPaths: [executable],
    });

    expect(outcome.sandboxed).toBe(true);
    expect(outcome.result.exitCode).toBe(0);
    const invocation = (await readFile(log, "utf8")).trim().split("\n").at(-1) ?? "";
    expect(invocation).toContain(`--exec ${executable}`);
    expect(invocation).not.toContain(`--ro ${executable}`);
  });

  it("runs git inside compiled Landlock + seccomp helper in strict mode without /proc", async () => {
    if (process.platform !== "linux") return;
    const work = await tempDir("git-gw-landlock-");
    const repo = join(work, "repo");
    const helper = join(work, "pr-agent-landlock-test");
    await initFixtureRepo(repo);

    await execFileAsync(join(REPO_ROOT, "sandbox", "build.sh"), [helper]);
    const available = await probeLandlockHelper(helper);
    if (!available) return;

    const gateway = createGitGateway({
      baseEnv: process.env,
      defaultSandboxMode: "strict",
      landlockHelperPath: helper,
    });
    const result = await gateway.exec({ cwd: repo, args: ["rev-parse", "HEAD"] });
    expect(result.exitCode).toBe(0);
    expect(result.sandboxed).toBe(true);
    expect(result.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);

    await expect(
      execFileAsync(helper, ["--ro", join(work, "does-not-exist"), "--", "/bin/true"]),
    ).rejects.toMatchObject({ code: 126 });

    await expect(
      execFileAsync(helper, [
        "--exec",
        "/usr",
        "--exec",
        "/bin",
        "--exec",
        "/lib",
        "--exec",
        "/lib64",
        "--ro",
        "/etc",
        "--rw",
        "/dev/null",
        "--",
        "/usr/bin/cat",
        "/proc/self/environ",
      ]),
    ).rejects.toThrow();
  });

  it("reports still_alive instead of complete when a killed process group does not exit", async () => {
    const pid = 999_123;
    const fakeChild = Object.assign(new ChildProcess(), { pid });
    vi.mocked(spawn).mockReturnValueOnce(fakeChild);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    let now = 1_000;
    vi.spyOn(perfHooksPerformance, "now").mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = gitProcessModule.runGitProcess(["status"], {
        cwd: process.cwd(),
        env: {},
        timeoutMs: 10,
        maxBufferBytes: 1024,
      });

      now += 20;
      await vi.advanceTimersToNextTimerAsync();
      now += 50;
      await vi.advanceTimersToNextTimerAsync();
      now += 5_000;
      await vi.advanceTimersToNextTimerAsync();
      now += 5_000;
      await vi.advanceTimersToNextTimerAsync();

      const outcome = await pending;
      expect(outcome.timedOut).toBe(true);
      expect(outcome.killed).toBe(true);
      expect(outcome.cleanup).toBe("still_alive");
      expect(outcome.cleanupErrorCode).toBe("ETIMEDOUT");
      expect(kill).toHaveBeenCalledWith(-pid, "SIGTERM");
      expect(kill).toHaveBeenCalledWith(-pid, "SIGKILL");
    } finally {
      vi.useRealTimers();
      vi.mocked(spawn).mockReset();
    }
  });
});
