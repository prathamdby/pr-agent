import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AppError } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import type {
  GitGateway,
  GitGatewayRequest,
  GitGatewayResult,
  GitSandboxMode,
} from "../security/contracts.ts";
import {
  LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
  LOCAL_WORKSPACE_GIT_MAX_BUFFER_BYTES,
} from "../settings/index.ts";
import {
  runGitProcess,
  type GitObjectStoreByteLimit,
  type GitProcessResult,
} from "./gitProcess.ts";

export const PINNED_GIT_CONFIG_ENTRIES = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "credential.helper=",
  "protocol.file.allow=never",
  "core.sshCommand=ssh",
  "core.symlinks=false",
  "submodule.recurse=false",
  "http.followRedirects=false",
  "core.alternateRefsCommand=",
  "core.attributesfile=/dev/null",
  "diff.external=",
  "diff.textconv=",
] as const;

export const INHERITED_GIT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "USER",
  "LOGNAME",
  "LANG",
  "SYSTEMROOT",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const SECURITY_GIT_ENV_BLOCKLIST: ReadonlySet<string> = new Set([
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_ATTR_NOSYSTEM",
  "GIT_ALLOW_PROTOCOL",
  "GIT_LFS_SKIP_SMUDGE",
  "GIT_TERMINAL_PROMPT",
  "GIT_NO_LAZY_FETCH",
  "GIT_EXEC_PATH",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_TEMPLATE_DIR",
  "GIT_ASKPASS",
  "GIT_TOKEN_FILE",
  "SSH_ASKPASS",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_PROXY_COMMAND",
  "GIT_PROTOCOL_FROM_USER",
  "GIT_COMMON_DIR",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_OBJECT_DIRECTORY",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "IFS",
]);

export const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "blame",
  "cat-file",
  "diff",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-list",
  "rev-parse",
  "show",
  "status",
  "version",
]);

export const POST_FETCH_READ_GIT_OPERATIONS: ReadonlySet<string> = new Set([
  "blame",
  "cat-file",
  "diff",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-list",
  "rev-parse",
  "show",
  "status",
]);

const FORBIDDEN_READ_ONLY_GLOBAL_FLAGS = [
  "-c",
  "--config-env",
  "--exec-path",
  "--upload-pack",
  "--receive-pack",
  "--html-path",
  "--man-path",
  "--info-path",
] as const;

const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(["-C", "--git-dir", "--work-tree"]);
const PINNED_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set(
  PINNED_GIT_CONFIG_ENTRIES.map((entry) => entry.slice(0, entry.indexOf("=")).toLowerCase()),
);
const FALLBACK_GIT_CANDIDATES = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"] as const;
const SYSTEM_EXEC_DIRS = ["/usr", "/bin", "/lib", "/lib64", "/sbin"] as const;
const SYSTEM_RO_DIRS = ["/etc"] as const;
const LANDLOCK_PROBE_TIMEOUT_MS = 2_000;

export type WorkspaceGitTestTransport = "http_loopback" | "local_file";

export type GitHttpAuth = {
  readonly remoteUrl: string;
  readonly token: string;
};

export function buildGitHttpAuthConfig(
  auth: GitHttpAuth,
): { readonly key: string; readonly value: string } | null {
  let remote: URL;
  try {
    remote = new URL(auth.remoteUrl);
  } catch {
    return null;
  }
  if (remote.protocol !== "https:" && remote.protocol !== "http:") return null;
  const encoded = Buffer.from(`x-access-token:${auth.token}`, "utf8").toString("base64");
  return {
    key: `http.${remote.origin}/.extraheader`,
    value: `Authorization: Basic ${encoded}`,
  };
}

const resolvedGitBinaryCache = new Map<string, string>();
const landlockProbeCache = new Map<string, Promise<boolean>>();
const landlockProbeResultCache = new Map<string, boolean>();
const landlockWarnedPaths = new Set<string>();

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveAbsoluteGitBinary(pathEnv: string | undefined): string {
  const cacheKey = pathEnv ?? "";
  const cached = resolvedGitBinaryCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const dirs = (pathEnv ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isAbsolute(entry));

  for (const dir of dirs) {
    const candidate = resolve(dir, "git");
    if (isExecutableFile(candidate)) {
      const resolved = realpathSync(candidate);
      resolvedGitBinaryCache.set(cacheKey, resolved);
      return resolved;
    }
  }

  for (const fallback of FALLBACK_GIT_CANDIDATES) {
    if (isExecutableFile(fallback)) {
      const resolved = realpathSync(fallback);
      resolvedGitBinaryCache.set(cacheKey, resolved);
      return resolved;
    }
  }

  throw new AppError({
    domain: "pr_workspace",
    kind: "git_failed",
    message: "Unable to resolve absolute git binary path",
    context: { spawnErrorCode: "ENOENT" },
  });
}

export function clearGitGatewayCachesForTest(): void {
  resolvedGitBinaryCache.clear();
  landlockProbeCache.clear();
  landlockProbeResultCache.clear();
  landlockWarnedPaths.clear();
}

export function defaultLandlockHelperPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "sandbox", `pr-agent-landlock-${process.arch}`),
    resolve(here, "..", "..", "sandbox", "pr-agent-landlock"),
    "/usr/local/bin/pr-agent-landlock",
  ] as const;
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return candidates[0];
}

export function parseGitSandboxMode(raw: string | undefined): GitSandboxMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return "auto";
  if (normalized === "auto" || normalized === "strict" || normalized === "off") return normalized;
  throw new AppError({
    domain: "config",
    kind: "invalid_enum",
    message: `Invalid GIT_SANDBOX_MODE "${raw}"; expected auto, strict, or off`,
    context: { env: "GIT_SANDBOX_MODE", value: raw },
  });
}

function getCachedLandlockAvailability(helperPath: string): boolean | undefined {
  if (process.platform !== "linux") return false;
  const cached = landlockProbeResultCache.get(helperPath);
  if (cached !== undefined) return cached;
  if (!isExecutableFile(helperPath)) {
    landlockProbeResultCache.set(helperPath, false);
    return false;
  }
  return undefined;
}

export function probeLandlockHelper(helperPath: string): Promise<boolean> {
  const syncResult = getCachedLandlockAvailability(helperPath);
  if (syncResult !== undefined) return Promise.resolve(syncResult);
  const existing = landlockProbeCache.get(helperPath);
  if (existing !== undefined) return existing;
  const promise = new Promise<boolean>((resolveProbe) => {
    execFile(
      helperPath,
      ["--probe"],
      {
        env: { LC_ALL: "C" },
        timeout: LANDLOCK_PROBE_TIMEOUT_MS,
      },
      (error) => {
        const ok = error == null;
        landlockProbeResultCache.set(helperPath, ok);
        resolveProbe(ok);
      },
    );
  });
  landlockProbeCache.set(helperPath, promise);
  return promise;
}

function isBlockedSecurityEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    SECURITY_GIT_ENV_BLOCKLIST.has(upper) ||
    upper.startsWith("GIT_CONFIG_KEY_") ||
    upper.startsWith("GIT_CONFIG_VALUE_")
  );
}

function configKeyOf(entry: string): string {
  const eq = entry.indexOf("=");
  return (eq < 0 ? entry : entry.slice(0, eq)).trim().toLowerCase();
}

export function buildHardenedGitArgs(
  args: readonly string[],
  testTransport?: WorkspaceGitTestTransport,
): string[] {
  const pinned: string[] = [];
  for (const entry of PINNED_GIT_CONFIG_ENTRIES) {
    if (testTransport === "local_file" && entry === "protocol.file.allow=never") {
      pinned.push("-c", "protocol.file.allow=always");
    } else {
      pinned.push("-c", entry);
    }
  }
  const sanitizedArgs: string[] = [];
  let inGlobalOptions = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (inGlobalOptions && arg === "-c" && i + 1 < args.length) {
      const value = args[i + 1] ?? "";
      if (PINNED_GIT_CONFIG_KEYS.has(configKeyOf(value))) {
        i += 1;
        continue;
      }
      sanitizedArgs.push(arg, value);
      i += 1;
      continue;
    }
    if (inGlobalOptions && arg.startsWith("-c") && arg.length > 2) {
      if (PINNED_GIT_CONFIG_KEYS.has(configKeyOf(arg.slice(2)))) continue;
    }
    if (inGlobalOptions && (arg === "-C" || arg === "--git-dir" || arg === "--work-tree")) {
      sanitizedArgs.push(arg);
      if (i + 1 < args.length) {
        sanitizedArgs.push(args[i + 1] ?? "");
        i += 1;
      }
      continue;
    }
    if (inGlobalOptions && !arg.startsWith("-")) inGlobalOptions = false;
    sanitizedArgs.push(arg);
  }
  return [...pinned, ...sanitizedArgs];
}

export function buildHardenedGitEnv(params: {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly noLazyFetch: boolean;
  readonly gitDir?: string;
  readonly workTree?: string;
  readonly httpAuth?: GitHttpAuth;
  readonly testTransport?: WorkspaceGitTestTransport;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED_GIT_ENV_ALLOWLIST) {
    const value = params.baseEnv[key];
    if (value !== undefined) env[key] = value;
  }

  if (params.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(params.extraEnv)) {
      if (!isBlockedSecurityEnvKey(key)) env[key] = value;
    }
  }

  if (params.gitDir) env.GIT_DIR = params.gitDir;
  if (params.workTree) env.GIT_WORK_TREE = params.workTree;

  const allowedProtocol =
    params.testTransport === "local_file"
      ? "file:https"
      : params.testTransport === "http_loopback"
        ? "http:https"
        : "https";

  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_CONFIG_COUNT = "0";
  env.GIT_CONFIG_PARAMETERS = "";
  const httpAuthConfig = params.httpAuth ? buildGitHttpAuthConfig(params.httpAuth) : null;
  if (httpAuthConfig !== null) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = httpAuthConfig.key;
    env.GIT_CONFIG_VALUE_0 = httpAuthConfig.value;
  }
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_ALLOW_PROTOCOL = allowedProtocol;
  env.GIT_LFS_SKIP_SMUDGE = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  delete env.GIT_EXEC_PATH;

  if (params.noLazyFetch) {
    env.GIT_NO_LAZY_FETCH = "1";
  } else {
    delete env.GIT_NO_LAZY_FETCH;
  }

  return env;
}

function isForbiddenReadOnlyFlag(arg: string): boolean {
  for (const flag of FORBIDDEN_READ_ONLY_GLOBAL_FLAGS) {
    if (arg === flag || arg.startsWith(`${flag}=`)) return true;
  }
  return false;
}

function isForbiddenReadOnlySubcommandFlag(subcommand: string, arg: string): boolean {
  if (arg === "--output" || arg.startsWith("--output=")) return true;
  if (subcommand === "grep") {
    if (arg === "-O" || arg.startsWith("-O")) return true;
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name.startsWith("--") && name.length >= 4 && "--open-files-in-pager".startsWith(name)) {
      return true;
    }
  }
  if (
    (subcommand === "diff" || subcommand === "log" || subcommand === "show") &&
    (arg === "--ext-diff" || arg === "--textconv")
  ) {
    return true;
  }
  return false;
}
export function assertReadOnlyGitArgs(args: readonly string[]): string {
  let subcommand: string | null = null;
  let subcommandIndex = -1;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (isForbiddenReadOnlyFlag(arg)) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "git_failed",
        message: `GitGateway rejected forbidden git flag: ${arg}`,
        context: { flag: arg },
      });
    }
    if (GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    subcommand = arg;
    subcommandIndex = i;
    break;
  }

  if (subcommand === null || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "git_failed",
      message: `GitGateway rejected disallowed git subcommand: ${subcommand ?? "(missing)"}`,
      context: { subcommand },
    });
  }

  for (let i = subcommandIndex + 1; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (isForbiddenReadOnlySubcommandFlag(subcommand, arg)) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "git_failed",
        message: `GitGateway rejected forbidden flag on read-only git subcommand: ${arg}`,
        context: { subcommand, flag: arg },
      });
    }
  }

  return subcommand;
}

function buildLandlockWrapperArgs(params: {
  readonly gitBinary: string;
  readonly gitArgs: readonly string[];
  readonly execPaths: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly writablePaths: readonly string[];
}): string[] {
  const wrapperArgs: string[] = [];
  const seenExec = new Set<string>();
  const seenRo = new Set<string>();
  const seenRw = new Set<string>();

  const pushExec = (path: string) => {
    if (!seenExec.has(path) && existsSync(path)) {
      seenExec.add(path);
      wrapperArgs.push("--exec", path);
    }
  };
  const pushRo = (path: string) => {
    if (!seenRo.has(path) && !seenRw.has(path) && !seenExec.has(path) && existsSync(path)) {
      seenRo.add(path);
      wrapperArgs.push("--ro", path);
    }
  };
  const pushRw = (path: string) => {
    if (!seenRw.has(path) && existsSync(path)) {
      seenRw.add(path);
      wrapperArgs.push("--rw", path);
    }
  };

  for (const dir of SYSTEM_EXEC_DIRS) pushExec(dir);
  pushExec(dirname(params.gitBinary));
  for (const path of params.execPaths) pushExec(path);
  for (const dir of SYSTEM_RO_DIRS) pushRo(dir);
  pushRw(devNull);

  for (const path of params.writablePaths) pushRw(path);
  for (const path of params.readOnlyPaths) pushRo(path);

  wrapperArgs.push("--", params.gitBinary, ...params.gitArgs);
  return wrapperArgs;
}

export type ExecHardenedGitParams = {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly noLazyFetch: boolean;
  readonly gitDir?: string;
  readonly workTree?: string;
  readonly httpAuth?: GitHttpAuth;
  readonly stdin?: Buffer | string;
  readonly timeoutMs: number;
  readonly maxBufferBytes: number;
  readonly signal?: AbortSignal;
  readonly objectStoreByteLimit?: GitObjectStoreByteLimit;
  readonly sandboxMode: GitSandboxMode;
  readonly landlockHelperPath?: string;
  readonly gitBinary?: string;
  readonly execPaths?: readonly string[];
  readonly readOnlyPaths?: readonly string[];
  readonly writablePaths?: readonly string[];
  readonly testTransport?: WorkspaceGitTestTransport;
};

function resolveSandboxSelection(
  sandboxMode: GitSandboxMode,
  helperPath: string,
  available: boolean,
): boolean {
  if (available) return true;
  if (sandboxMode === "strict") {
    throw new AppError({
      domain: "pr_workspace",
      kind: "git_failed",
      message: "Git Landlock sandbox helper is unavailable in strict mode",
      context: { sandboxMode: "strict", helperPath },
    });
  }
  if (!landlockWarnedPaths.has(helperPath)) {
    landlockWarnedPaths.add(helperPath);
    logWarn("git_sandbox_unavailable", { sandboxMode: "auto", helperPath });
  }
  return false;
}

export function execHardenedGitProcess(
  params: ExecHardenedGitParams,
): Promise<{ readonly result: GitProcessResult; readonly sandboxed: boolean }> {
  const gitBinary = params.gitBinary ?? resolveAbsoluteGitBinary(params.baseEnv.PATH);
  const gitArgs = buildHardenedGitArgs(params.args, params.testTransport);
  const env = buildHardenedGitEnv({
    baseEnv: params.baseEnv,
    extraEnv: params.extraEnv,
    noLazyFetch: params.noLazyFetch,
    gitDir: params.gitDir,
    workTree: params.workTree,
    httpAuth: params.httpAuth,
    testTransport: params.testTransport,
  });

  const helperPath = params.landlockHelperPath ?? defaultLandlockHelperPath();

  const spawnWithSandbox = (
    useSandbox: boolean,
  ): Promise<{ readonly result: GitProcessResult; readonly sandboxed: boolean }> => {
    const executable = useSandbox ? helperPath : gitBinary;
    const finalArgs = useSandbox
      ? buildLandlockWrapperArgs({
          gitBinary,
          gitArgs,
          execPaths: params.execPaths ?? [],
          readOnlyPaths: params.readOnlyPaths ?? [params.cwd],
          writablePaths: params.writablePaths ?? [],
        })
      : gitArgs;

    return runGitProcess(finalArgs, {
      executable,
      cwd: params.cwd,
      env,
      timeoutMs: params.timeoutMs,
      maxBufferBytes: params.maxBufferBytes,
      stdin: params.stdin,
      signal: params.signal,
      objectStoreByteLimit: params.objectStoreByteLimit,
    }).then((result) => ({ result, sandboxed: useSandbox }));
  };

  if (params.sandboxMode === "off") return spawnWithSandbox(false);
  const syncAvailable = getCachedLandlockAvailability(helperPath);
  if (syncAvailable !== undefined) {
    return spawnWithSandbox(resolveSandboxSelection(params.sandboxMode, helperPath, syncAvailable));
  }
  return probeLandlockHelper(helperPath).then((available) =>
    spawnWithSandbox(resolveSandboxSelection(params.sandboxMode, helperPath, available)),
  );
}

export type CreateGitGatewayOptions = {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly defaultSandboxMode?: GitSandboxMode;
  readonly landlockHelperPath?: string;
  readonly gitBinary?: string;
};

export function createGitGateway(options: CreateGitGatewayOptions = {}): GitGateway {
  const baseEnv = options.baseEnv ?? {};
  const defaultSandboxMode =
    options.defaultSandboxMode ?? parseGitSandboxMode(baseEnv.GIT_SANDBOX_MODE);
  const gitBinary = options.gitBinary ?? resolveAbsoluteGitBinary(baseEnv.PATH);
  const landlockHelperPath = options.landlockHelperPath ?? defaultLandlockHelperPath();

  return {
    async exec(request: GitGatewayRequest): Promise<GitGatewayResult> {
      assertReadOnlyGitArgs(request.args);
      const sandboxMode = request.sandboxMode ?? defaultSandboxMode;
      const readOnlyPaths: string[] = [request.cwd];
      if (request.env?.GIT_DIR) readOnlyPaths.push(request.env.GIT_DIR);
      if (request.env?.GIT_WORK_TREE) readOnlyPaths.push(request.env.GIT_WORK_TREE);

      const { result, sandboxed } = await execHardenedGitProcess({
        args: request.args,
        cwd: request.cwd,
        baseEnv,
        extraEnv: request.env,
        noLazyFetch: true,
        timeoutMs: request.timeoutMs ?? LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
        maxBufferBytes: request.maxOutputBytes ?? LOCAL_WORKSPACE_GIT_MAX_BUFFER_BYTES,
        signal: request.signal,
        sandboxMode,
        landlockHelperPath,
        gitBinary,
        readOnlyPaths,
        writablePaths: [],
      });

      if (result.aborted) {
        throw new AppError({
          domain: "agent_work",
          kind: "execution_aborted",
          message: "GitGateway command aborted",
          context: { cwd: request.cwd },
        });
      }
      if (result.spawnErrorCode != null) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "git_failed",
          message: `GitGateway failed to spawn git (${result.spawnErrorCode})`,
          context: { spawnErrorCode: result.spawnErrorCode, sandboxed },
        });
      }
      if (result.timedOut) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "git_failed",
          message: `GitGateway command timed out after ${request.timeoutMs ?? LOCAL_WORKSPACE_FETCH_TIMEOUT_MS} ms`,
          context: { cleanup: result.cleanup, sandboxed },
        });
      }
      if (result.cleanup === "failed" || result.cleanup === "still_alive") {
        throw new AppError({
          domain: "pr_workspace",
          kind: "git_failed",
          message: `GitGateway process group cleanup did not complete (${result.cleanup})`,
          context: {
            cleanup: result.cleanup,
            ...(result.cleanupErrorCode != null
              ? { cleanupErrorCode: result.cleanupErrorCode }
              : {}),
            sandboxed,
          },
        });
      }

      return {
        exitCode: result.exitCode ?? 128,
        stdout: result.stdout.toString("utf8"),
        stderr: result.stderr.toString("utf8"),
        truncated: result.outputLimited,
        sandboxed,
        durationMs: result.elapsedMs,
      };
    },
  };
}
