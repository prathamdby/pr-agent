import { lstat, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import {
  botGitPerson,
  buildTriageCommitAttribution,
  formatCoAuthoredByTrailer,
  type GitPerson,
  type TriageCommitAttribution,
} from "../agent/triage/triagePolicy.ts";
import { isTriageControlPath, normalizeRepoRelativePath } from "../agent/triage/triagePolicy.ts";
import { AppError, isAppError } from "../errors/appError.ts";
import type { BotIdentity } from "../github/appAuth.ts";
import { containsHighConfidenceSecret } from "../security/redact.ts";
import {
  LOCAL_WORKSPACE_CLONE_TIMEOUT_MS,
  LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
  LOCAL_WORKSPACE_MAX_FETCH_BYTES,
  LOCAL_WORKSPACE_MIN_FREE_SPACE_BYTES,
  SENSITIVE_PATH_PATTERNS,
  TRIAGE_COMMIT_BODY_MAX_BULLETS,
  TRIAGE_COMMIT_MAX_FILES,
  TRIAGE_COMMIT_SUBJECT_MAX_CHARS,
  TRIAGE_COMMIT_TYPES,
  TRIAGE_MAX_COMMIT_DIFF_LINES,
} from "../settings/index.ts";
import { cleanupStaleLocalPrWorkspaces, stripWorkspaceSymlinks } from "./localPrWorkspace.ts";
import {
  assertWorkspacePath,
  createWritableRepositoryReader,
  runWorkspaceGit,
  type RepositoryReader,
} from "./repositoryReader.ts";
import {
  allocateWorkspaceResource,
  assertGitRepoPart,
  createGitCredentialFiles,
  assertGitSha,
  enforceObjectStoreByteCap,
  ensureWorkspaceFreeSpaceAfterSweep,
  WRITABLE_WORKSPACE_ROOT_PREFIX,
} from "./workspaceResource.ts";

export type CommitArgs = {
  readonly files: readonly string[];
  readonly subject: string;
  readonly body?: readonly string[];
  readonly person?: GitPerson;
  readonly coAuthoredBy?: readonly GitPerson[];
};

export type WritablePrCheckout = {
  readonly dir: string;
  readonly reader: RepositoryReader;
  readonly headRef: string;
  readonly baseSha: string;
  readonly commit: (args: CommitArgs) => Promise<{ sha: string; diff: string }>;
  readonly push: () => Promise<void>;
  readonly listCommittedShas: () => readonly string[];
  readonly listCommittedDetails: () => readonly CommittedDetail[];
};

export type CommittedDetail = {
  readonly sha: string;
  readonly subject: string;
  readonly body?: readonly string[];
  readonly diff: string;
  readonly binaryContainsSecret?: boolean;
};

export class StaleHeadPushError extends AppError {
  constructor(message = "Pull request head moved before triage push") {
    super({ domain: "triage", kind: "stale_head_push", message });
    this.name = "StaleHeadPushError";
  }
}

type WritablePrCheckoutParams = {
  readonly owner: string;
  readonly repo: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly installationToken: string;
  readonly botIdentity: BotIdentity;
  readonly commitAttribution?: TriageCommitAttribution;
  readonly beforeCommit?: () => Promise<void>;
  readonly beforePush?: () => Promise<void>;
  readonly remoteUrlOverride?: string;
  readonly maxFetchBytes?: number;
};

const COMMIT_SUBJECT_RE = new RegExp(`^(${TRIAGE_COMMIT_TYPES.join("|")}): ([^A-Z].*)$`);

const hasBadPersonChars = (s: string) => s.includes("<") || s.includes(">") || /[\r\n\0]/.test(s);

const hasCommitMessageLineBreak = (s: string) => /[\r\n\u2028\u2029\0]/.test(s);

function validateGitPerson(person: GitPerson, field: string) {
  const name = person.name.trim();
  const email = person.email.trim();
  if (!name || hasBadPersonChars(name)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_identity_invalid",
      message: `${field} name is invalid`,
      context: { field },
    });
  }
  if (!email.includes("@") || hasBadPersonChars(email)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_identity_invalid",
      message: `${field} email is invalid`,
      context: { field },
    });
  }
}

function assertHeadRef(value: string) {
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.startsWith("-") ||
    !/^[A-Za-z0-9._/-]+$/.test(value) ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("\\") ||
    value.includes("@{") ||
    value.endsWith(".") ||
    value.split("/").some((part) => part.length === 0 || part.endsWith(".lock"))
  ) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "unsafe_head_ref",
      message: "headRef is not git-safe",
      context: { headRef: value },
    });
  }
}

export function buildCommitCommandArgs(args: CommitArgs): readonly string[] {
  if (args.subject.length > TRIAGE_COMMIT_SUBJECT_MAX_CHARS) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_subject_too_long",
      message: `Commit subject exceeds ${TRIAGE_COMMIT_SUBJECT_MAX_CHARS} characters`,
      context: { maxChars: TRIAGE_COMMIT_SUBJECT_MAX_CHARS },
    });
  }
  if (hasCommitMessageLineBreak(args.subject)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_subject_invalid",
      message: "Commit subject must be a single line without control characters",
    });
  }
  if (args.subject.endsWith(".")) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_subject_trailing_period",
      message: "Commit subject must not end with a period",
    });
  }
  if (!COMMIT_SUBJECT_RE.test(args.subject)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_subject_invalid",
      message: "Commit subject does not match the triage commit contract",
    });
  }
  let body: string | undefined;
  if (args.body && args.body.length > 0) {
    if (args.body.length > TRIAGE_COMMIT_BODY_MAX_BULLETS) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "commit_body_too_many_bullets",
        message: `Commit body accepts at most ${TRIAGE_COMMIT_BODY_MAX_BULLETS} bullets`,
        context: { maxBullets: TRIAGE_COMMIT_BODY_MAX_BULLETS },
      });
    }
    for (const line of args.body) {
      if (!line.startsWith("- ")) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "commit_body_invalid_prefix",
          message: "Commit body lines must start with '- '",
        });
      }
      if (hasCommitMessageLineBreak(line)) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "commit_body_invalid",
          message: "Commit body bullets must be a single line without control characters",
        });
      }
      if (line.endsWith(".")) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "commit_body_trailing_period",
          message: "Commit body bullets must not end with a period",
        });
      }
      if (!/^[A-Z]/.test(line.slice(2).trim().split(/\s+/, 1)[0] ?? "")) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "commit_body_capitalization",
          message: "Commit body bullet first word must be capitalized",
        });
      }
    }
    body = args.body.join("\n");
  }
  const coAuthors = args.coAuthoredBy ?? [];
  for (const person of coAuthors) validateGitPerson(person, "coAuthoredBy");
  const trailers =
    coAuthors.length > 0 ? coAuthors.map(formatCoAuthoredByTrailer).join("\n") : undefined;
  const messageBody =
    [body, trailers].filter((part): part is string => part != null).join("\n\n") || undefined;
  return messageBody == null
    ? ["commit", "-n", "-m", args.subject]
    : ["commit", "-n", "-m", args.subject, "-m", messageBody];
}

export function gitIdentityEnv(person: GitPerson): Record<string, string> {
  validateGitPerson(person, "person");
  return {
    GIT_AUTHOR_NAME: person.name,
    GIT_AUTHOR_EMAIL: person.email,
    GIT_COMMITTER_NAME: person.name,
    GIT_COMMITTER_EMAIL: person.email,
  };
}

function isBlockedCommitPath(canonicalPath: string): boolean {
  const normalized = normalizeRepoRelativePath(canonicalPath);
  return (
    normalized.split("/").some((s) => s.toLowerCase() === ".git") ||
    SENSITIVE_PATH_PATTERNS.some((p) => p.test(normalized)) ||
    isTriageControlPath(normalized)
  );
}

async function validateCommitFile(
  root: string,
  realRoot: string,
  requestedPath: string,
): Promise<{ path: string; missing: boolean }> {
  if (requestedPath.includes("\0")) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Path traversal attempt detected: ${requestedPath}`,
      context: { path: requestedPath },
    });
  }
  const fullPath = assertWorkspacePath(root, requestedPath);
  const canonicalPath = relative(root, fullPath).replace(/\\/g, "/");
  if (!canonicalPath || canonicalPath === ".") {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `Path traversal attempt detected: ${requestedPath}`,
      context: { path: requestedPath },
    });
  }
  if (isBlockedCommitPath(canonicalPath)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "sensitive_path",
      message: `commitFix blocked sensitive path "${canonicalPath}"`,
      context: { path: canonicalPath },
    });
  }

  const segments = canonicalPath.split("/");
  let deepestExistingPath = root;
  let deepestExistingDepth = 0;
  let leafEntry: Awaited<ReturnType<typeof lstat>> | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const segPath = resolve(root, ...segments.slice(0, i + 1));
    const entry = await lstat(segPath).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      ) {
        return null;
      }
      throw error;
    });
    if (!entry) break;
    if (entry.isSymbolicLink()) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "symlink_escape",
        message: `Symlink escape blocked: ${requestedPath}`,
        context: { path: canonicalPath },
      });
    }
    deepestExistingPath = segPath;
    deepestExistingDepth = i + 1;
    if (i === segments.length - 1) leafEntry = entry;
  }

  if (leafEntry && !leafEntry.isFile()) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "path_traversal",
      message: `commitFix only accepts regular file paths: ${canonicalPath}`,
      context: { path: canonicalPath },
    });
  }
  const realDeepest = await realpath(deepestExistingPath);
  if (realDeepest !== realRoot && !realDeepest.startsWith(realRoot + sep)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "symlink_escape",
      message: `Symlink escape blocked: ${requestedPath}`,
      context: { path: canonicalPath },
    });
  }
  const realRel = relative(realRoot, realDeepest).replace(/\\/g, "/");
  const resolvedCanonical = [
    ...(realRel ? [realRel] : []),
    ...segments.slice(deepestExistingDepth),
  ].join("/");
  if (isBlockedCommitPath(resolvedCanonical)) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "sensitive_path",
      message: `commitFix blocked sensitive path "${resolvedCanonical}"`,
      context: { path: resolvedCanonical },
    });
  }
  return { path: resolvedCanonical, missing: leafEntry == null };
}

async function validateFiles(
  root: string,
  files: readonly string[],
  git: (args: readonly string[]) => Promise<{ stdout: string }>,
): Promise<readonly string[]> {
  if (files.length === 0) {
    throw new AppError({
      domain: "pr_workspace",
      kind: "commit_fix_no_files",
      message: "commitFix requires at least one file",
    });
  }
  const realRoot = await realpath(root);
  const validated: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const { path: canonical, missing } = await validateCommitFile(root, realRoot, file);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    validated.push(canonical);
    if (validated.length > TRIAGE_COMMIT_MAX_FILES) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "commit_fix_too_many_files",
        message: `commitFix accepts at most ${TRIAGE_COMMIT_MAX_FILES} files`,
        context: { maxFiles: TRIAGE_COMMIT_MAX_FILES },
      });
    }
    if (missing) {
      const { stdout } = await git(["ls-tree", "-z", "HEAD", "--", `:(literal)${canonical}`]);
      if (
        !/^100(?:644|755) blob [a-f0-9]+\t/.test(stdout) ||
        stdout.slice(stdout.indexOf("\t") + 1) !== `${canonical}\0`
      ) {
        throw new AppError({
          domain: "pr_workspace",
          kind: "path_traversal",
          message: `commitFix requires an exact tracked file for deletion: ${canonical}`,
          context: { path: canonical },
        });
      }
    }
  }
  return validated;
}

export async function withWritablePrCheckout<T>(
  params: WritablePrCheckoutParams,
  fn: (checkout: WritablePrCheckout) => Promise<T>,
): Promise<T> {
  const { owner, repo, headRef, headSha, installationToken, botIdentity } = params;
  assertGitRepoPart(owner, "owner");
  assertGitRepoPart(repo, "repo");
  assertHeadRef(headRef);
  assertGitSha(headSha, "headSha");
  await ensureWorkspaceFreeSpaceAfterSweep(
    tmpdir(),
    LOCAL_WORKSPACE_MIN_FREE_SPACE_BYTES,
    "Insufficient free space for writable checkout",
    () => cleanupStaleLocalPrWorkspaces(),
  );

  const resource = await allocateWorkspaceResource({
    prefix: WRITABLE_WORKSPACE_ROOT_PREFIX,
    installationToken,
    createCredentials: createGitCredentialFiles,
  });
  try {
    const dir = join(resource.rootDir, "checkout");
    const remoteUrl = params.remoteUrlOverride ?? `https://github.com/${owner}/${repo}.git`;
    const maxFetchBytes = params.maxFetchBytes ?? LOCAL_WORKSPACE_MAX_FETCH_BYTES;
    const objectsDir = join(dir, ".git", "objects");
    const committed: CommittedDetail[] = [];
    const defaultAttribution =
      params.commitAttribution ?? buildTriageCommitAttribution({ botIdentity, triggerer: null });
    const botPerson = botGitPerson(botIdentity);

    const git = (
      args: readonly string[],
      timeoutMs = LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
      extraEnv?: Record<string, string>,
    ) =>
      runWorkspaceGit(args, {
        cwd: dir,
        timeoutMs,
        askpass: resource.credentials.askpass,
        tokenFile: resource.credentials.tokenFile,
        extraEnv,
        objectStoreByteLimit: { objectsDir, maxBytes: maxFetchBytes },
        redactSecrets: [installationToken],
      });

    await mkdir(dir, { recursive: true });
    await git(["init"], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
    await git(["remote", "add", "origin", remoteUrl], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
    await git(
      [
        "fetch",
        "--no-tags",
        "--depth=1",
        "--no-recurse-submodules",
        "origin",
        `refs/heads/${headRef}`,
      ],
      LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
    );
    await enforceObjectStoreByteCap(objectsDir, maxFetchBytes);
    await git(["checkout", "-f", "FETCH_HEAD"], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
    await enforceObjectStoreByteCap(objectsDir, maxFetchBytes);
    const { stdout: fetchedHead } = await git(["rev-parse", "HEAD"]);
    if (fetchedHead.trim().toLowerCase() !== headSha.toLowerCase()) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "head_sha_mismatch",
        message: `Fetched PR head ${fetchedHead.trim()} does not match expected headSha ${headSha}`,
        context: { fetchedHead: fetchedHead.trim(), headSha },
      });
    }
    await stripWorkspaceSymlinks(dir);
    await git(["config", "user.name", botPerson.name], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);
    await git(["config", "user.email", botPerson.email], LOCAL_WORKSPACE_CLONE_TIMEOUT_MS);

    return await fn({
      dir,
      reader: createWritableRepositoryReader(dir, { objectsDir, maxBytes: maxFetchBytes }),
      headRef,
      baseSha: headSha,
      commit: async (args) => {
        const files = await validateFiles(dir, args.files, git);
        const commitArgs = buildCommitCommandArgs({
          files,
          subject: args.subject,
          body: args.body,
          coAuthoredBy: args.coAuthoredBy ?? defaultAttribution.coAuthoredBy,
        });
        const pathspecs = files.map((f) => `:(literal)${f}`);
        await git(["reset"]);
        await git(["add", "--", ...pathspecs]);
        const stagedDiff = async (format: "--binary" | "--text") =>
          (
            await git([
              "-c",
              "diff.noprefix=false",
              "-c",
              "diff.mnemonicPrefix=false",
              "diff",
              "--cached",
              format,
              "--src-prefix=a/",
              "--dst-prefix=b/",
              "--no-color",
              "--no-renames",
              "--no-textconv",
              "--no-ext-diff",
              "--",
              ...pathspecs,
            ])
          ).stdout;
        const diff = await stagedDiff("--binary");
        const binaryContainsSecret =
          diff.includes("\nGIT binary patch\n") &&
          containsHighConfidenceSecret(await stagedDiff("--text"));
        const changedLines = diff
          .split("\n")
          .filter((l) => /^[+-]/.test(l) && !l.startsWith("+++") && !l.startsWith("---")).length;
        if (changedLines > TRIAGE_MAX_COMMIT_DIFF_LINES) {
          await git(["reset"]);
          throw new AppError({
            domain: "pr_workspace",
            kind: "commit_diff_not_minimal",
            message: "commitFix rejected: staged diff is not minimal",
          });
        }
        await params.beforeCommit?.();
        await git(
          commitArgs,
          LOCAL_WORKSPACE_FETCH_TIMEOUT_MS,
          gitIdentityEnv(args.person ?? defaultAttribution.person),
        );
        const committedSha = (await git(["rev-parse", "HEAD"])).stdout.trim();
        committed.push({
          sha: committedSha,
          subject: args.subject,
          ...(args.body !== undefined && args.body.length > 0 ? { body: args.body } : {}),
          diff,
          ...(binaryContainsSecret ? { binaryContainsSecret } : {}),
        });
        return { sha: committedSha, diff };
      },
      push: async () => {
        await params.beforePush?.();
        try {
          await git(["push", "origin", `HEAD:refs/heads/${headRef}`]);
        } catch (error) {
          const stderr = isAppError(error) ? error.context.stderr : undefined;
          if (
            typeof stderr === "string" &&
            /non-fast-forward|fetch first|stale info|rejected/i.test(stderr)
          ) {
            throw new StaleHeadPushError();
          }
          throw error;
        }
      },
      listCommittedShas: () => committed.map((item) => item.sha),
      listCommittedDetails: () => [...committed],
    });
  } finally {
    await resource.release();
  }
}
