import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../../errors/appError.ts";
import type { AppErrorKind } from "../../errors/appErrorCodes.ts";
import { SENSITIVE_PATH_PATTERNS } from "../../settings/index.ts";

export const TRIAGE_CONTROL_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.(?!\.?(?:\/|$))/,
  /(^|\/)CODEOWNERS$/i,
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
  /\.tf$/i,
  /(^|\/)vercel\.json$/i,
  /(^|\/)netlify\.toml$/i,
  /(^|\/)fly\.toml$/i,
  /(^|\/)Procfile$/i,
  /(^|\/)cloudbuild\.ya?ml$/i,
  /(^|\/)buildspec\.ya?ml$/i,
  /(^|\/)Jenkinsfile$/i,
  /(^|\/)azure-pipelines(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)bitbucket-pipelines\.ya?ml$/i,
  /(^|\/)appveyor\.ya?ml$/i,
  /(^|\/)Taskfile(?:\.[^/]+)?\.ya?ml$/i,
  /(^|\/)Makefile$/i,
  /(^|\/)package\.json$/i,
  /\.jsonc$/i,
  /(^|\/)pnpm-workspace\.ya?ml$/i,
  /(^|\/)pubspec\.ya?ml$/i,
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

export function normalizeRepoRelativePath(path: string) {
  return path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

export function isTriageControlPath(path: string) {
  const normalized = normalizeRepoRelativePath(path);
  return (
    SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized)) ||
    TRIAGE_CONTROL_PATH_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

function isRepoFilePath(path: string) {
  return (
    !/^[a-z]:/i.test(path) &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function matchesSafeNewFileClass(path: string) {
  return TRIAGE_SAFE_NEW_FILE_PATTERNS.some((pattern) => pattern.test(path));
}

export function isTriageSafeNewFilePath(path: string) {
  const normalized = normalizeRepoRelativePath(path);
  return (
    isRepoFilePath(normalized) &&
    !isTriageControlPath(normalized) &&
    matchesSafeNewFileClass(normalized)
  );
}

function throwBlocked(kind: AppErrorKind<"triage">, message: string, path: string): never {
  throw new AppError({
    domain: "triage",
    kind,
    message,
    context: { path },
  });
}

function throwInvalidFilePath(path: string): never {
  throw new AppError({
    domain: "pr_workspace",
    kind: "path_traversal",
    message: `Triage requires a repository-relative file path: "${path}"`,
    context: { path },
  });
}

function throwNotAFile(path: string): never {
  throw new AppError({
    domain: "triage",
    kind: "path_not_file",
    message: `Triage path does not resolve to a regular file: "${path}"`,
    context: { path },
  });
}

async function assertCheckoutFile(root: string, path: string) {
  let current = root;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const entry = await lstat(current).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (entry === null) return;
    if (entry.isSymbolicLink()) {
      throwBlocked("symlink_escape_blocked", `Blocked symlink in triage path "${path}"`, path);
    }
    const valid = index === parts.length - 1 ? entry.isFile() : entry.isDirectory();
    if (!valid) throwNotAFile(path);
  }
}

export async function assertTriageWritablePath({
  root,
  path,
  mode,
  implicatedPaths,
}: {
  readonly root: string;
  readonly path: string;
  readonly mode: "edit" | "create" | "stage";
  readonly implicatedPaths: ReadonlySet<string>;
}) {
  const normalized = normalizeRepoRelativePath(path);
  if (!isRepoFilePath(normalized)) throwInvalidFilePath(normalized);
  if (isTriageControlPath(normalized)) {
    throwBlocked(
      "control_path_blocked",
      `Blocked triage write to control-plane path "${normalized}"`,
      normalized,
    );
  }

  const safeNew = matchesSafeNewFileClass(normalized);
  if (mode === "create") {
    if (!safeNew) {
      throwBlocked(
        "unsafe_new_file_blocked",
        `Triage may only create files in explicitly safe path classes (blocked "${normalized}")`,
        normalized,
      );
    }
  } else if (mode !== "stage" || !safeNew) {
    const implicated = [...implicatedPaths].some(
      (entry) => normalizeRepoRelativePath(entry) === normalized,
    );
    if (!implicated) {
      throwBlocked(
        "path_not_implicated",
        `Triage may not ${mode} a file outside the finding inventory (blocked "${normalized}")`,
        normalized,
      );
    }
  }

  await assertCheckoutFile(root, normalized);
  return { fullPath: join(root, normalized), relativePath: normalized };
}

export function assertTriageStagePaths({
  root,
  files,
  implicatedPaths,
}: {
  readonly root: string;
  readonly files: readonly string[];
  readonly implicatedPaths: ReadonlySet<string>;
}) {
  return Promise.all(
    files.map(async (path) => {
      const result = await assertTriageWritablePath({ root, path, mode: "stage", implicatedPaths });
      return result.relativePath;
    }),
  );
}
