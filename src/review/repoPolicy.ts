import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import * as v from "valibot";
import {
  renderAgentInstructionFilesTrustGuidance,
  renderRepoPolicyTrustGuidance,
  wrapUntrustedBlock,
} from "../prompts/shared.ts";
import { logWarn } from "../evlog.ts";
import {
  AGENT_INSTRUCTION_FILENAMES,
  isAllowlistedPolicyPath,
  MAX_AGENT_INSTRUCTION_BYTES,
  MAX_AGENT_INSTRUCTION_FILE_BYTES,
  MAX_REPO_POLICY_BYTES,
  MAX_REPO_POLICY_FILE_BYTES,
  MAX_REPO_POLICY_FILES,
  MAX_REPO_POLICY_INSTRUCTION_CHARS,
  MAX_REPO_POLICY_PATH_PATTERN_CHARS,
  REPO_POLICY_DIRNAME,
  REPO_POLICY_EXTENSION,
} from "../settings/index.ts";
import { errorCode, errorMessage } from "../errors/appError.ts";
import type { PolicySnapshot } from "../prWorkspace/policySnapshot.ts";
import type { LocalPrChangedFile } from "../prWorkspace/repositoryReader.ts";

const FENCED_JSON = /```(?:json)?\s*([\s\S]*?)```/i;

export function parseEmbeddedJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(FENCED_JSON);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

type AgentInstructionFilename = (typeof AGENT_INSTRUCTION_FILENAMES)[number];

export type AgentInstructionFile = {
  readonly filename: AgentInstructionFilename;
  readonly body: string;
};

export type AgentInstructionDrop = {
  readonly filename: string;
  readonly reason: string;
};

export type AgentInstructionFilesResult =
  | { kind: "absent"; drops?: readonly AgentInstructionDrop[] }
  | {
      kind: "ok";
      files: readonly AgentInstructionFile[];
      drops?: readonly AgentInstructionDrop[];
    };

export type AgentInstructionCandidate = {
  readonly path: string;
  readonly body: string;
};

type LoadedAgentInstruction =
  | {
      readonly filename: AgentInstructionFilename;
      readonly logPath: string;
      readonly kind: "loaded";
      readonly body: string;
    }
  | {
      readonly filename: AgentInstructionFilename;
      readonly logPath: string;
      readonly kind: "skip";
      readonly reason: string;
    };

async function discoverAgentInstructionFile(
  checkoutRoot: string,
  filename: AgentInstructionFilename,
): Promise<LoadedAgentInstruction | null> {
  const absolutePath = join(checkoutRoot, filename);
  let fileStat;
  try {
    fileStat = await stat(absolutePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    return { filename, logPath: absolutePath, kind: "skip", reason: errorMessage(error) };
  }
  if (!fileStat.isFile()) {
    return { filename, logPath: absolutePath, kind: "skip", reason: "not a regular file" };
  }
  let raw: string;
  try {
    raw = await readFile(absolutePath, "utf8");
  } catch (error) {
    return { filename, logPath: absolutePath, kind: "skip", reason: errorMessage(error) };
  }
  const body = raw.trim();
  if (body.length === 0) {
    return { filename, logPath: absolutePath, kind: "skip", reason: "empty after trim" };
  }
  return { filename, logPath: absolutePath, kind: "loaded", body };
}

function finalizeAgentInstructionFiles(
  entries: readonly LoadedAgentInstruction[],
  maxBytes: number,
): AgentInstructionFilesResult {
  const files: AgentInstructionFile[] = [];
  const drops: AgentInstructionDrop[] = [];
  let aggregateBytes = 0;

  for (const entry of entries) {
    if (entry.kind === "skip") {
      drops.push({ filename: entry.filename, reason: entry.reason });
      logWarn("agent_instruction_file_skipped", { path: entry.logPath, reason: entry.reason });
      continue;
    }
    const byteLength = Buffer.byteLength(entry.body, "utf8");
    if (byteLength > MAX_AGENT_INSTRUCTION_FILE_BYTES) {
      drops.push({ filename: entry.filename, reason: "file exceeds size cap" });
      logWarn("agent_instruction_file_skipped", {
        path: entry.logPath,
        reason: "file exceeds size cap",
      });
      continue;
    }
    if (aggregateBytes + byteLength > maxBytes) {
      drops.push({ filename: entry.filename, reason: "aggregate size cap exceeded" });
      logWarn("agent_instruction_file_skipped", {
        path: entry.logPath,
        reason: "aggregate size cap exceeded",
      });
      break;
    }
    aggregateBytes += byteLength;
    files.push({ filename: entry.filename, body: entry.body });
  }

  return files.length === 0 ? { kind: "absent", drops } : { kind: "ok", files, drops };
}

export async function loadAgentInstructionFiles(
  source: string | readonly AgentInstructionCandidate[],
  maxBytes: number = MAX_AGENT_INSTRUCTION_BYTES,
): Promise<AgentInstructionFilesResult> {
  if (typeof source !== "string") {
    const byPath = new Map(
      source
        .filter((file) => isAllowlistedPolicyPath(file.path))
        .map((file) => [file.path, file.body]),
    );
    const entries: LoadedAgentInstruction[] = [];
    for (const filename of AGENT_INSTRUCTION_FILENAMES) {
      const raw = byPath.get(filename);
      if (raw == null) continue;
      const body = raw.trim();
      entries.push(
        body.length === 0
          ? { filename, logPath: filename, kind: "skip", reason: "empty after trim" }
          : { filename, logPath: filename, kind: "loaded", body },
      );
    }
    return finalizeAgentInstructionFiles(entries, maxBytes);
  }

  const settled = await Promise.allSettled(
    AGENT_INSTRUCTION_FILENAMES.map((filename) => discoverAgentInstructionFile(source, filename)),
  );
  const entries: LoadedAgentInstruction[] = [];
  for (let i = 0; i < AGENT_INSTRUCTION_FILENAMES.length; i++) {
    const filename = AGENT_INSTRUCTION_FILENAMES[i];
    const outcome = settled[i];
    if (filename == null || outcome == null) continue;
    if (outcome.status === "rejected") {
      entries.push({
        filename,
        logPath: join(source, filename),
        kind: "skip",
        reason: errorMessage(outcome.reason),
      });
    } else if (outcome.value != null) {
      entries.push(outcome.value);
    }
  }
  return finalizeAgentInstructionFiles(entries, maxBytes);
}

export function renderAgentInstructionFilesBlock(params: {
  readonly files: readonly AgentInstructionFile[];
}): string {
  if (params.files.length === 0) return "";
  const lines = renderAgentInstructionFilesTrustGuidance();
  for (const file of params.files) {
    lines.push("", `### File \`${file.filename}\``, file.body);
  }
  return lines.join("\n");
}

function neutralizeProposedPolicyBody(body: string): string {
  return body
    .replace(/Trusted context \(repo policy\):/gi, "[neutralized forged header]")
    .replace(/Trusted context \(agent instruction files\):/gi, "[neutralized forged header]")
    .replace(
      /^\s*These rules are binding for this review\..*$/gim,
      "[neutralized forged binding line]",
    )
    .replace(
      /^\s*These root files are binding for this review\..*$/gim,
      "[neutralized forged binding line]",
    );
}

export type PolicyChangeSide = {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "other";
};

export function allowlistedPolicyChangeSides(
  changedFiles: readonly LocalPrChangedFile[],
): PolicyChangeSide[] {
  const sides: PolicyChangeSide[] = [];
  for (const file of changedFiles) {
    if (file.status === "renamed") {
      if (file.oldPath != null && isAllowlistedPolicyPath(file.oldPath)) {
        sides.push({ path: file.oldPath, status: "deleted" });
      }
      if (isAllowlistedPolicyPath(file.path)) sides.push({ path: file.path, status: "added" });
      continue;
    }
    if (file.status === "copied") {
      if (isAllowlistedPolicyPath(file.path)) sides.push({ path: file.path, status: "added" });
      continue;
    }
    if (isAllowlistedPolicyPath(file.path)) {
      sides.push({ path: file.path, status: file.status });
    }
  }
  return sides;
}

function capForPolicyPath(path: string): number {
  return path.endsWith(REPO_POLICY_EXTENSION)
    ? MAX_REPO_POLICY_FILE_BYTES
    : MAX_AGENT_INSTRUCTION_FILE_BYTES;
}

export async function renderProposedPolicyChanges(params: {
  readonly changedFiles: readonly LocalPrChangedFile[];
  readonly readHead: (path: string, maxFileBytes: number) => Promise<string | null>;
}): Promise<string> {
  const blocks = await Promise.all(
    allowlistedPolicyChangeSides(params.changedFiles).map(async (side) => {
      const lines = [`Proposed policy change (${side.status}) \`${side.path}\`:`];
      if (side.status !== "deleted") {
        const body = await params.readHead(side.path, capForPolicyPath(side.path));
        if (body != null) {
          const policyFile = side.path.endsWith(REPO_POLICY_EXTENSION);
          lines.push(
            wrapUntrustedBlock(
              policyFile ? "proposed_policy_change" : "proposed_agent_instruction",
              neutralizeProposedPolicyBody(body),
            ),
          );
        }
      }
      return lines.join("\n");
    }),
  );
  return blocks.join("\n\n");
}

export function recordedPolicyBaseSha(snapshot: PolicySnapshot): string | null {
  if (snapshot.kind === "skipped") return null;
  return snapshot.kind === "unavailable" ? (snapshot.baseSha ?? null) : snapshot.baseSha;
}

export function reviewPolicySummaryAlert(
  snapshot: PolicySnapshot,
  changedFiles: readonly LocalPrChangedFile[],
): string | undefined {
  if (snapshot.kind === "unavailable") {
    if (snapshot.reason === "missing_base_sha" || snapshot.baseSha == null) {
      return "repository policy could not be read because the base commit sha was missing; this review ran with no binding policy";
    }
    return `repository policy could not be read at ${snapshot.baseSha.slice(0, 7)}; this review ran with no binding policy`;
  }
  if (snapshot.kind !== "ok" || allowlistedPolicyChangeSides(changedFiles).length === 0) {
    return undefined;
  }
  return `this PR changes review policy; the review applied the base copy at ${snapshot.baseSha.slice(0, 7)}; changes take effect after merge`;
}

const frontmatterSchema = v.looseObject({
  globs: v.optional(v.union([v.string(), v.array(v.string())])),
  alwaysApply: v.optional(v.boolean()),
});

export type RepoPolicyRule = {
  readonly filename: string;
  readonly relativePath: string;
  readonly alwaysApply: boolean;
  readonly globs: readonly string[];
  readonly body: string;
};

export type RepoPolicy = {
  readonly rules: readonly RepoPolicyRule[];
};

export type RepoPolicyDrop = {
  readonly filename: string;
  readonly reason: "body-cut" | "file-skipped";
  readonly omittedChars?: number;
};

export type RepoPolicyResult =
  | { kind: "absent"; drops?: readonly RepoPolicyDrop[] }
  | { kind: "invalid"; reason: string; drops?: readonly RepoPolicyDrop[] }
  | { kind: "ok"; policy: RepoPolicy; drops?: readonly RepoPolicyDrop[] };

function matchesPathGlob(filename: string, pattern: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/");
  const globstarMiddle = "\0GLOBSTAR_MIDDLE\0";
  const globstarTrailing = "\0GLOBSTAR_TRAILING\0";
  const globstarLeading = "\0GLOBSTAR_LEADING\0";
  const globstarStandalone = "\0GLOBSTAR_STANDALONE\0";
  const regexString = normalizedPattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/(^|\/)\*\*(\/|$)/g, (_match, before, after) => {
      if (before && after) return globstarMiddle;
      if (before) return globstarTrailing;
      if (after) return globstarLeading;
      return globstarStandalone;
    })
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll(globstarMiddle, "/(?:.*/)?")
    .replaceAll(globstarTrailing, "/.*")
    .replaceAll(globstarLeading, "(?:^|.*/)")
    .replaceAll(globstarStandalone, ".*");
  return new RegExp(`^${regexString}$`).test(filename.replace(/\\/g, "/"));
}

function sanitizeRenderedPolicyText(value: string): string {
  return value.split(/\r?\n/).join(" ").trim();
}

function normalizeGlobs(value: string | string[] | undefined): string[] {
  if (value == null) return [];
  const raw = Array.isArray(value) ? value : [value];
  return raw
    .map((glob) => glob.trim().slice(0, MAX_REPO_POLICY_PATH_PATTERN_CHARS))
    .filter((glob) => glob.length > 0);
}

function effectiveAlwaysApply(params: {
  readonly alwaysApply: boolean | undefined;
  readonly globs: readonly string[];
}): boolean {
  if (params.alwaysApply === true) return true;
  if (params.alwaysApply === false) return false;
  return params.globs.length === 0;
}

export function ruleConsidersFile(rule: RepoPolicyRule, file: string): boolean {
  return rule.alwaysApply || rule.globs.some((pattern) => matchesPathGlob(file, pattern));
}

function ruleApplies(rule: RepoPolicyRule, changedFiles?: readonly string[]): boolean {
  if (!changedFiles) return true;
  return changedFiles.some((filename) => ruleConsidersFile(rule, filename));
}

export type PolicyCandidatePair<T extends { readonly file: string }> = {
  readonly finding: T;
  readonly rule: RepoPolicyRule;
};

export function candidatePolicyPairs<T extends { readonly file: string }>(params: {
  readonly policy: RepoPolicyResult;
  readonly findings: readonly T[];
}): readonly PolicyCandidatePair<T>[] {
  if (params.policy.kind !== "ok") return [];
  const pairs: PolicyCandidatePair<T>[] = [];
  for (const finding of params.findings) {
    for (const rule of params.policy.policy.rules) {
      if (ruleConsidersFile(rule, finding.file)) {
        pairs.push({ finding, rule });
      }
    }
  }
  return pairs;
}

function parseMdcContent(
  raw: string,
):
  | { kind: "ok"; alwaysApply: boolean; globs: string[]; body: string; omittedChars: number }
  | { kind: "invalid"; reason: string } {
  const trimmed = raw.replace(/^\uFEFF/, "");
  let frontmatterRaw: string | undefined;
  let bodyRaw: string;

  if (trimmed.startsWith("---")) {
    const end = trimmed.indexOf("\n---", 3);
    if (end === -1) return { kind: "invalid", reason: "unclosed frontmatter" };
    frontmatterRaw = trimmed.slice(3, end).replace(/^\r?\n/, "");
    bodyRaw = trimmed.slice(end + 4).replace(/^\r?\n/, "");
  } else {
    bodyRaw = trimmed;
  }

  let alwaysApply: boolean | undefined;
  let globs: string[] = [];
  if (frontmatterRaw != null && frontmatterRaw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = parseYaml(frontmatterRaw);
    } catch {
      return { kind: "invalid", reason: "malformed frontmatter yaml" };
    }
    if (parsed != null && (typeof parsed !== "object" || Array.isArray(parsed))) {
      return { kind: "invalid", reason: "frontmatter must be a mapping" };
    }
    const validated = v.safeParse(frontmatterSchema, parsed ?? {});
    if (!validated.success) {
      return { kind: "invalid", reason: "frontmatter schema validation failed" };
    }
    alwaysApply = validated.output.alwaysApply;
    globs = normalizeGlobs(validated.output.globs);
  }

  const trimmedBody = bodyRaw.trim();
  const body = trimmedBody.slice(0, MAX_REPO_POLICY_INSTRUCTION_CHARS);
  if (!body) return { kind: "invalid", reason: "empty body" };

  return {
    kind: "ok",
    alwaysApply: effectiveAlwaysApply({ alwaysApply, globs }),
    globs,
    body,
    omittedChars: trimmedBody.length - body.length,
  };
}

function policySlugFromPath(filePath: string): string {
  const parts = filePath.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return "policy";
  const raw = parts
    .map((part, index) => (index === parts.length - 1 ? part.replace(/\.[^.]+$/, "") : part))
    .join("-");
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "policy";
}

function defaultGlobsForPath(filePath: string): string[] {
  const sanitized = sanitizeRenderedPolicyText(filePath).slice(
    0,
    MAX_REPO_POLICY_PATH_PATTERN_CHARS,
  );
  return sanitized ? [sanitized] : ["**/*"];
}

export type RepoPolicyCandidate = {
  readonly path: string;
  readonly body: string;
};

function policyFilename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

export async function loadRepoPolicy(
  source: string | readonly RepoPolicyCandidate[],
  maxBytes: number = MAX_REPO_POLICY_BYTES,
): Promise<RepoPolicyResult> {
  if (typeof source !== "string") return loadRepoPolicyCandidates(source, maxBytes);
  return loadRepoPolicyFromCheckout(source, maxBytes);
}

type PolicyBodySource = {
  readonly filename: string;
  readonly relativePath: string;
  readonly logPath: string;
  readonly read: () => Promise<string>;
};

async function parseRepoPolicySources(
  sources: readonly PolicyBodySource[],
  maxBytes: number,
): Promise<RepoPolicyResult> {
  if (sources.length === 0) return { kind: "absent", drops: [] };

  const rules: RepoPolicyRule[] = [];
  const drops: RepoPolicyDrop[] = [];
  let aggregateBytes = 0;

  for (const source of sources.slice(MAX_REPO_POLICY_FILES)) {
    drops.push({ filename: source.filename, reason: "file-skipped" });
    logWarn("repo_policy_rule_skipped", { path: source.logPath, reason: "file cap exceeded" });
  }

  for (const source of sources.slice(0, MAX_REPO_POLICY_FILES)) {
    let raw: string;
    try {
      raw = await source.read();
    } catch (error) {
      drops.push({ filename: source.filename, reason: "file-skipped" });
      logWarn("repo_policy_rule_skipped", { path: source.logPath, reason: errorMessage(error) });
      continue;
    }

    const byteLength = Buffer.byteLength(raw, "utf8");
    if (byteLength > MAX_REPO_POLICY_FILE_BYTES) {
      drops.push({ filename: source.filename, reason: "file-skipped" });
      logWarn("repo_policy_rule_skipped", {
        path: source.logPath,
        reason: "file exceeds size cap",
      });
      continue;
    }
    if (aggregateBytes + byteLength > maxBytes) {
      drops.push({ filename: source.filename, reason: "file-skipped" });
      logWarn("repo_policy_rule_skipped", {
        path: source.logPath,
        reason: "aggregate size cap exceeded",
      });
      continue;
    }

    const parsed = parseMdcContent(raw);
    if (parsed.kind === "invalid") {
      drops.push({ filename: source.filename, reason: "file-skipped" });
      logWarn("repo_policy_rule_skipped", { path: source.logPath, reason: parsed.reason });
      continue;
    }
    if (parsed.omittedChars > 0) {
      drops.push({
        filename: source.filename,
        reason: "body-cut",
        omittedChars: parsed.omittedChars,
      });
      logWarn("repo_policy_body_cut", {
        path: source.logPath,
        omittedChars: parsed.omittedChars,
      });
    }

    aggregateBytes += byteLength;
    rules.push({
      filename: source.filename,
      relativePath: source.relativePath,
      alwaysApply: parsed.alwaysApply,
      globs: parsed.globs,
      body: parsed.body,
    });
  }

  if (rules.length === 0) return { kind: "invalid", reason: "no usable .mdc rules", drops };
  return { kind: "ok", policy: { rules }, drops };
}

async function loadRepoPolicyCandidates(
  candidates: readonly RepoPolicyCandidate[],
  maxBytes: number,
): Promise<RepoPolicyResult> {
  const sources = candidates
    .filter(
      (file) => isAllowlistedPolicyPath(file.path) && file.path.endsWith(REPO_POLICY_EXTENSION),
    )
    .map((file) => ({
      filename: policyFilename(file.path),
      relativePath: file.path,
      logPath: file.path,
      read: async () => file.body,
    }))
    .toSorted((a, b) => a.relativePath.localeCompare(b.relativePath));
  return parseRepoPolicySources(sources, maxBytes);
}

async function loadRepoPolicyFromCheckout(
  agentCwd: string,
  maxBytes: number = MAX_REPO_POLICY_BYTES,
): Promise<RepoPolicyResult> {
  const policyDir = join(agentCwd, REPO_POLICY_DIRNAME);
  let entries;
  try {
    entries = await readdir(policyDir, { withFileTypes: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { kind: "absent", drops: [] };
    if (code === "ENOTDIR") return { kind: "invalid", reason: "not a directory", drops: [] };
    return { kind: "invalid", reason: errorMessage(error), drops: [] };
  }

  const sources = entries
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith(REPO_POLICY_EXTENSION) && !entry.name.startsWith("."),
    )
    .map((entry) => entry.name)
    .toSorted()
    .map((filename) => {
      const absolutePath = join(policyDir, filename);
      return {
        filename,
        relativePath: `${REPO_POLICY_DIRNAME}/${filename}`,
        logPath: absolutePath,
        read: () => readFile(absolutePath, "utf8"),
      };
    });
  return parseRepoPolicySources(sources, maxBytes);
}

export function renderRepoPolicyBlock(params: {
  policy: RepoPolicy;
  changedFiles?: readonly string[];
}): string {
  const applicableRules = params.policy.rules.filter((rule) =>
    ruleApplies(rule, params.changedFiles),
  );
  if (applicableRules.length === 0) return "";
  const lines = renderRepoPolicyTrustGuidance();
  for (const rule of applicableRules) {
    lines.push(`- Rule \`${rule.relativePath}\`: ${sanitizeRenderedPolicyText(rule.body)}`);
  }
  return lines.join("\n");
}

function renderNewMdcSuggestion(params: {
  readonly relativePath: string;
  readonly globs: readonly string[];
  readonly instruction: string;
  readonly preamble?: string;
}): string {
  return [
    ...(params.preamble ? [params.preamble] : []),
    `Create \`${params.relativePath}\` with:`,
    "",
    "```mdc",
    "---",
    "globs:",
    ...params.globs.map((glob) => `  - "${glob}"`),
    "alwaysApply: false",
    "---",
    "",
    params.instruction,
    "```",
  ].join("\n");
}

export function renderPolicySuggestionForDismissed(params: {
  readonly filePath: string;
  readonly dismissalEvidence: string;
  readonly policyResult?: RepoPolicyResult;
}): string {
  const policyResult = params.policyResult ?? { kind: "absent" as const };
  const instruction = sanitizeRenderedPolicyText(params.dismissalEvidence).slice(
    0,
    MAX_REPO_POLICY_INSTRUCTION_CHARS,
  );
  const globs = defaultGlobsForPath(params.filePath);
  const newRelativePath = `${REPO_POLICY_DIRNAME}/${policySlugFromPath(params.filePath)}${REPO_POLICY_EXTENSION}`;

  if (policyResult.kind === "ok") {
    const matches = policyResult.policy.rules.filter((rule) =>
      ruleApplies(rule, [params.filePath]),
    );
    const [target] = matches;
    if (matches.length === 1 && target != null) {
      return [`Append this to \`${target.relativePath}\`:`, "", "```md", instruction, "```"].join(
        "\n",
      );
    }
  }

  return renderNewMdcSuggestion({
    relativePath: newRelativePath,
    globs,
    instruction,
    preamble:
      policyResult.kind === "invalid"
        ? `\`${REPO_POLICY_DIRNAME}/\` exists but could not be used (${policyResult.reason}).`
        : undefined,
  });
}
