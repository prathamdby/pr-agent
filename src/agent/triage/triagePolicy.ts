import { lstat, realpath } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { AppError, type AppErrorKind } from "../../errors/appError.ts";
import type { BotIdentity } from "../../github/appAuth.ts";
import { isPullRequestOpenAndUnmerged } from "../../github/listPullRequestFiles.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import { assertWorkspacePath } from "../../prWorkspace/repositoryReader.ts";
import { SENSITIVE_PATH_PATTERNS } from "../../settings/index.ts";

export class TriageCancelledError extends AppError {
  constructor(message = "Triage work was cancelled") {
    super({ domain: "triage", kind: "cancelled", message });
    this.name = "TriageCancelledError";
  }
}

export class TriageClosedPullRequestError extends AppError {
  constructor(message = "Pull request is closed or merged; triage will not write to its branch") {
    super({ domain: "triage", kind: "closed_pull_request", message });
    this.name = "TriageClosedPullRequestError";
  }
}

export async function assertTriagePullRequestWritable(prSurface: PrSurface) {
  const { pullRequest } = await prSurface.getHead();
  if (!isPullRequestOpenAndUnmerged(pullRequest)) throw new TriageClosedPullRequestError();
}

export type GitPerson = { readonly name: string; readonly email: string };

export type TriageCommitAttribution = {
  readonly person: GitPerson;
  readonly coAuthoredBy: readonly GitPerson[];
  readonly source: "human" | "app";
};

export function githubNoreplyEmail(userId: number, login: string): string {
  return `${userId}+${login}@users.noreply.github.com`;
}

export function botGitPerson(bot: BotIdentity): GitPerson {
  return { name: bot.login, email: githubNoreplyEmail(bot.userId, bot.login) };
}

export function buildTriageCommitAttribution(params: {
  readonly botIdentity: BotIdentity;
  readonly triggerer: GitPerson | null;
}): TriageCommitAttribution {
  const bot = botGitPerson(params.botIdentity);
  return params.triggerer == null
    ? { person: bot, coAuthoredBy: [], source: "app" }
    : { person: params.triggerer, coAuthoredBy: [bot], source: "human" };
}

export function gitPersonFromGithubUser(user: {
  readonly id: number;
  readonly login: string;
  readonly name?: string | null;
  readonly email?: string | null;
  readonly type?: string;
}): GitPerson | null {
  if (!Number.isFinite(user.id) || user.id <= 0) return null;
  const login = user.login.trim();
  if (!login || user.type === "Bot" || login.endsWith("[bot]")) return null;
  const name =
    (user.name?.trim() || login)
      .replace(/[\r\n]+/g, " ")
      .split("\0")
      .join(" ")
      .trim() || login;
  if (!name) return null;
  const email = (user.email?.trim() || githubNoreplyEmail(user.id, login)).trim();
  return email.includes("@") ? { name, email } : null;
}

export function formatCoAuthoredByTrailer(person: GitPerson): string {
  return `Co-authored-by: ${person.name} <${person.email}>`;
}

export const TRIAGE_CONTROL_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.github(\/|$)/i,
  /(^|\/)\.husky(\/|$)/i,
  /(^|\/)\.git\/hooks(\/|$)/i,
  /(^|\/)CODEOWNERS$/i,
  /(^|\/)\.pre-commit-config\.ya?ml$/i,
  /(^|\/)lefthook\.ya?ml$/i,
  /(^|\/)Dockerfile(?:\.[^/]+)?$/i,
  /(^|\/)docker-compose[^/]*\.ya?ml$/i,
  /(^|\/)compose[^/]*\.ya?ml$/i,
  /(^|\/)Chart\.ya?ml$/i,
  /(^|\/)values(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)helm(\/|$)/i,
  /(^|\/)k8s(\/|$)/i,
  /(^|\/)kubernetes(\/|$)/i,
  /(^|\/)deploy(\/|$)/i,
  /(^|\/)deployment[s]?(\/|$)/i,
  /(^|\/)\.terraform(\/|$)/i,
  /\.tf$/i,
  /(^|\/)vercel\.json$/i,
  /(^|\/)netlify\.toml$/i,
  /(^|\/)fly\.toml$/i,
  /(^|\/)Procfile$/i,
  /(^|\/)\.circleci(\/|$)/i,
  /(^|\/)\.gitlab-ci\.ya?ml$/i,
  /(^|\/)cloudbuild\.ya?ml$/i,
  /(^|\/)buildspec\.ya?ml$/i,
  /(^|\/)Jenkinsfile$/i,
  /(^|\/)\.buildkite(\/|$)/i,
  /(^|\/)azure-pipelines(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)\.travis\.ya?ml$/i,
  /(^|\/)bitbucket-pipelines\.ya?ml$/i,
  /(^|\/)appveyor\.ya?ml$/i,
  /(^|\/)\.drone\.ya?ml$/i,
  /(^|\/)Taskfile(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)Makefile$/i,
  /(^|\/)package\.json$/i,
  /(^|\/)\.npmrc$/i,
  /\.jsonc$/i,
  /(^|\/)\.yarnrc(?:\.yml)?$/i,
  /(^|\/)\.pnpmfile\.cjs$/i,
  /(^|\/)pnpm-workspace\.ya?ml$/i,
  /(^|\/)\.pubignore$/i,
  /(^|\/)pubspec\.ya?ml$/i,
  /(^|\/)\.gitmodules$/i,
  /(^|\/)pyproject\.toml$/i,
  /(^|\/)setup\.(?:py|cfg)$/i,
  /(^|\/)poetry\.lock$/i,
  /(^|\/)uv\.lock$/i,
  /(^|\/)Cargo\.toml$/i,
  /(^|\/)Cargo\.lock$/i,
  /(^|\/)go\.(?:mod|work)$/i,
  /(^|\/)go\.sum$/i,
  /(^|\/)Gemfile$/i,
  /(^|\/)Gemfile\.lock$/i,
  /(^|\/)build\.gradle(?:\.kts)?$/i,
  /(^|\/)pom\.xml$/i,
  /(^|\/)CMakeLists\.txt$/i,
  /(^|\/)bunfig\.toml$/i,
  /(^|\/)deno\.jsonc?$/i,
  /(^|\/)deno\.lock$/i,
];

export const TRIAGE_SAFE_NEW_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)(__)?tests?(__)?\//i,
  /(^|\/)docs?\//i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
  /\.md$/i,
];

const COMBINED_TRIAGE_CONTROL_PATH_RE = new RegExp(
  [...SENSITIVE_PATH_PATTERNS, ...TRIAGE_CONTROL_PATH_PATTERNS]
    .map((p) => `(?:${p.source})`)
    .join("|"),
  "i",
);

export function normalizeRepoRelativePath(path: string): string {
  const slashNormalized = path.includes("\\") ? path.replace(/\\/g, "/") : path;
  return slashNormalized.startsWith("./")
    ? slashNormalized.replace(/^(?:\.\/)+/, "")
    : slashNormalized;
}

export function isTriageControlPath(path: string): boolean {
  return COMBINED_TRIAGE_CONTROL_PATH_RE.test(normalizeRepoRelativePath(path));
}

export function isTriageSafeNewFilePath(path: string): boolean {
  const normalized = normalizeRepoRelativePath(path);
  return (
    !isTriageControlPath(normalized) &&
    TRIAGE_SAFE_NEW_FILE_PATTERNS.some((p) => p.test(normalized))
  );
}

function throwBlocked(kind: AppErrorKind<"triage">, message: string, path: string): never {
  throw new AppError({ domain: "triage", kind, message, context: { path } });
}

export async function assertTriageWritablePath(params: {
  readonly root: string;
  readonly path: string;
  readonly mode: "edit" | "create" | "stage";
  readonly implicatedPaths: ReadonlySet<string>;
}): Promise<{ readonly fullPath: string; readonly relativePath: string }> {
  const normalized = normalizeRepoRelativePath(params.path);
  const implicated = new Set([...params.implicatedPaths].map(normalizeRepoRelativePath));
  if (isTriageControlPath(normalized)) {
    throwBlocked(
      "control_path_blocked",
      `Blocked triage write to control-plane path "${normalized}"`,
      normalized,
    );
  }
  if (params.mode === "edit" && !implicated.has(normalized)) {
    throwBlocked(
      "path_not_implicated",
      `Triage may only edit files implicated by the finding inventory (blocked "${normalized}")`,
      normalized,
    );
  }
  if (params.mode === "create" && !isTriageSafeNewFilePath(normalized)) {
    throwBlocked(
      "unsafe_new_file_blocked",
      `Triage may only create files in explicitly safe path classes (blocked "${normalized}")`,
      normalized,
    );
  }
  if (
    params.mode === "stage" &&
    !implicated.has(normalized) &&
    !isTriageSafeNewFilePath(normalized)
  ) {
    throwBlocked(
      "path_not_implicated",
      `Triage may only stage implicated finding files or explicitly safe new files (blocked "${normalized}")`,
      normalized,
    );
  }
  const fullPath = assertWorkspacePath(params.root, normalized);
  const probePath = params.mode === "create" ? dirname(fullPath) : fullPath;
  if (await lstat(probePath).catch(() => null)) {
    const [realRoot, realCandidate] = await Promise.all([
      realpath(params.root),
      realpath(probePath),
    ]);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
      throwBlocked(
        "symlink_escape_blocked",
        `Blocked path that resolves outside the triage checkout: "${probePath}"`,
        probePath,
      );
    }
  }
  return { fullPath, relativePath: relative(params.root, fullPath).replace(/\\/g, "/") };
}

export function assertTriageStagePaths(params: {
  readonly root: string;
  readonly files: readonly string[];
  readonly implicatedPaths: ReadonlySet<string>;
}): Promise<readonly string[]> {
  return Promise.all(
    params.files.map(
      async (file) =>
        (
          await assertTriageWritablePath({
            root: params.root,
            path: file,
            mode: "stage",
            implicatedPaths: params.implicatedPaths,
          })
        ).relativePath,
    ),
  );
}

const GIT_NAMED_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

function unquoteGitPath(token: string): string | undefined {
  if (!token.startsWith('"')) return token.length > 0 ? token : undefined;
  if (!token.endsWith('"') || token.length < 2) return undefined;
  const body = token.slice(1, -1);
  const bytes: number[] = [];
  let ascii = "";
  const flush = () => {
    if (bytes.length === 0) return;
    ascii += Buffer.from(bytes).toString("utf8");
    bytes.length = 0;
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char !== "\\") {
      flush();
      ascii += char;
      continue;
    }
    const next = body[index + 1];
    if (next == null) return undefined;
    const octal = body.slice(index + 1, index + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      index += 3;
      continue;
    }
    flush();
    ascii += GIT_NAMED_ESCAPES[next] ?? next;
    index += 1;
  }
  flush();
  return ascii;
}

function findClosingQuote(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") index += 2;
    else if (text[index] === '"') return index;
    else index += 1;
  }
  return -1;
}

function readDiffGitToken(text: string, start: number) {
  if (text[start] === '"') {
    const end = findClosingQuote(text, start);
    if (end < 0) return undefined;
    const raw = unquoteGitPath(text.slice(start, end + 1));
    return raw === undefined ? undefined : { value: raw, end: end + 1 };
  }
  let end = start;
  while (end < text.length && text[end] !== " ") end += 1;
  return end === start ? undefined : { value: text.slice(start, end), end };
}

function decodeTailBPath(tail: string): string | undefined {
  const value = tail.startsWith('"')
    ? (() => {
        const token = readDiffGitToken(tail, 0);
        return token !== undefined && token.end === tail.length ? token.value : undefined;
      })()
    : tail;
  return value?.startsWith("b/") ? value.slice(2) : undefined;
}

function parseDiffGitBPath(rest: string): string | undefined {
  if (rest.startsWith('"')) {
    const aToken = readDiffGitToken(rest, 0);
    if (aToken === undefined || !aToken.value.startsWith("a/") || rest[aToken.end] !== " ") {
      return undefined;
    }
    return decodeTailBPath(rest.slice(aToken.end + 1));
  }
  let fallback: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] !== " ") continue;
    const next = rest[i + 1];
    if (next !== "b" && !(next === '"' && rest[i + 2] === "b")) continue;
    const aPath = rest.slice(0, i);
    if (!aPath.startsWith("a/")) continue;
    const bPath = decodeTailBPath(rest.slice(i + 1));
    if (bPath === undefined) continue;
    fallback ??= bPath;
    if (aPath.slice(2) === bPath) return bPath;
  }
  return fallback;
}

export function pathsFromUnifiedDiff(diff: string): readonly string[] {
  const paths: string[] = [];
  for (const line of diff.split("\n")) {
    const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!normalized.startsWith("diff --git ")) continue;
    const bPath = parseDiffGitBPath(normalized.slice("diff --git ".length));
    if (bPath) paths.push(bPath);
  }
  return [...new Set(paths)];
}
