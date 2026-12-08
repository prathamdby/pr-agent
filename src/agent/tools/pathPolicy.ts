import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  assertPathAllowedForAsk,
  isSensitivePath,
  pathAllowedForAsk,
  type AskPathGate,
} from "../ask/askSafety.ts";
import { isTriageControlPath, normalizeRepoRelativePath } from "../triage/triageWritePolicy.ts";
import { AppError } from "../../errors/appError.ts";
import { normalizeEvidencePath } from "../../review/findings/evidenceLedger.ts";
import {
  assertContainedWorkspacePath,
  assertWorkspacePath,
  type PathPolicy,
} from "../../prWorkspace/repositoryReader.ts";

export function createPathPolicy(
  root: string,
  profile:
    | { readonly kind: "investigation"; readonly gate: AskPathGate }
    | { readonly kind: "verification" | "triage" },
) {
  let realRootPromise: Promise<string> | undefined;
  const resolveRealRoot = () => {
    realRootPromise ??= realpath(root).catch((error: unknown) => {
      realRootPromise = undefined;
      throw error;
    });
    return realRootPromise;
  };

  const normalize = (path: string) =>
    profile.kind === "triage" ? normalizeRepoRelativePath(path) : normalizeEvidencePath(path);
  const allowsProfile = (path: string) => {
    if (profile.kind === "investigation") return pathAllowedForAsk(path, profile.gate);
    return profile.kind === "triage" ? !isTriageControlPath(path) : !isSensitivePath(path);
  };
  const allows = (path: string) => {
    const normalized = normalize(path);
    return isRelativeWorkspacePath(normalized) && allowsProfile(normalized);
  };
  const assertDiff = (path: string) => {
    const normalized = normalize(path);
    if (!isRelativeWorkspacePath(normalized)) {
      throw new AppError({
        domain: "pr_workspace",
        kind: "path_traversal",
        message: "Expected a non-reserved workspace-relative path",
        context: { path: normalized },
      });
    }
    if (profile.kind === "investigation") assertPathAllowedForAsk(normalized, profile.gate);
    else if (!allowsProfile(normalized))
      throw new AppError({
        domain: profile.kind,
        kind: "sensitive_path_blocked",
        message: `Blocked sensitive path "${normalized}"`,
        context: { path: normalized },
      });
    return normalized;
  };
  const allowsSearch = (path: string) => {
    if (profile.kind === "investigation") return Promise.resolve(allows(path));
    return resolveRealRoot().then((realRoot) => isAllowedTriageSearchPath(root, realRoot, path));
  };
  return ((pinnedReturn: PathPolicy) => pinnedReturn)({
    allows,
    assertDiff,
    resolveRead: async (path) => assertContainedWorkspacePath(root, assertDiff(path)),
    allowsSearch,
  });
}

function isRelativeWorkspacePath(path: string) {
  return (
    path.length > 0 &&
    !isAbsolute(path) &&
    !path.includes("\0") &&
    !path.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")
  );
}

async function isAllowedTriageSearchPath(root: string, realRoot: string, path: string) {
  const normalized = normalizeRepoRelativePath(path);
  if (!isRelativeWorkspacePath(normalized) || isTriageControlPath(normalized))
    return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(false);

  try {
    const fullPath = assertWorkspacePath(root, path);
    const realCandidate = await realpath(fullPath);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
      return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(false);
    }
    const target = relative(realRoot, realCandidate);
    return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(
      isRelativeWorkspacePath(target) && !isTriageControlPath(target),
    );
  } catch {
    return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(false);
  }
}

export async function isTriageSearchPathAllowed(root: string, path: string) {
  return ((pinnedReturn: boolean | Promise<boolean>) => pinnedReturn)(
    isAllowedTriageSearchPath(root, await realpath(root), path),
  );
}
