import {
  MAX_ASK_QUESTION_CHARS,
  REVIEW_TRUSTED_AUTHOR_ASSOCIATIONS,
  REVIEW_WORKFLOW_START_UNGATED_ASSOCIATIONS,
  askQuestionTooLongHint,
} from "../settings/index.ts";

export const ASK_QUESTION_TOO_LONG_HINT = askQuestionTooLongHint();

const SLASH_COMMAND_RE = /^\/([a-z0-9-]+)(?:\s|$)/;
const REVIEW_FORCE_RE = /^\/review\s+force(?:\s|$)/;
const TRIAGE_PREVIEW_RE = /^\/triage\s+preview(?:\s|$)/;
const TRIAGE_BULK_RE = /^\/triage\s+all(?:\s|$)/;
const ASK_COMMAND_RE = /^\/ask(?:\s+(.*))?$/;

export type ParsedTriageCommand =
  | { readonly kind: "apply" }
  | { readonly kind: "preview" }
  | { readonly kind: "bulk"; readonly excludeThreadRootCommentIds: readonly number[] }
  | { readonly kind: "invalid"; readonly reason: "unknown_subcommand" | "invalid_exclude" };

export type AskQuestionParseResult =
  | { readonly kind: "ok"; readonly question: string }
  | { readonly kind: "not_ask" }
  | { readonly kind: "missing" }
  | { readonly kind: "too_long" };

export type ReviewAuthorTrust = "trusted" | "awaiting_maintainer_approval" | "awaiting_approval";

export function firstNonEmptyLine(text: string): string {
  return text.match(/^.*\S.*$/m)?.[0] ?? "";
}

export function parseSlashCommand(body: string): string | null {
  return firstNonEmptyLine(body).match(SLASH_COMMAND_RE)?.[1] ?? null;
}

export function isReviewForceCommand(body: string): boolean {
  return REVIEW_FORCE_RE.test(firstNonEmptyLine(body));
}

export function parseTriageCommand(body: string): ParsedTriageCommand | null {
  if (parseSlashCommand(body) !== "triage") return null;
  const first = firstNonEmptyLine(body);
  if (TRIAGE_PREVIEW_RE.test(first)) return { kind: "preview" };
  if (TRIAGE_BULK_RE.test(first)) {
    const rest = first.replace(/^\/triage\s+all(?:\s+|$)/, "").trim();
    if (rest.length === 0) return { kind: "bulk", excludeThreadRootCommentIds: [] };
    if (rest !== "exclude" && !rest.startsWith("exclude ") && !rest.startsWith("exclude\t")) {
      return { kind: "invalid", reason: "unknown_subcommand" };
    }
    const tokens = rest
      .slice("exclude".length)
      .trim()
      .split(/[,\s]+/)
      .filter((t) => t.length > 0);
    if (tokens.length === 0) return { kind: "invalid", reason: "invalid_exclude" };
    const ids: number[] = [];
    for (const token of tokens) {
      if (!/^[1-9][0-9]*$/.test(token)) return { kind: "invalid", reason: "invalid_exclude" };
      const id = Number(token);
      if (!Number.isSafeInteger(id)) return { kind: "invalid", reason: "invalid_exclude" };
      ids.push(id);
    }
    return { kind: "bulk", excludeThreadRootCommentIds: ids };
  }
  return first.replace(/^\/triage(?:\s+|$)/, "").trim().length === 0
    ? { kind: "apply" }
    : { kind: "invalid", reason: "unknown_subcommand" };
}

export function botMentionLogins(botLogin: string): readonly string[] {
  const trimmed = botLogin.trim();
  if (!trimmed) return [];
  const logins = [trimmed];
  if (trimmed.toLowerCase().endsWith("[bot]")) {
    const slug = trimmed.slice(0, -"[bot]".length);
    if (slug.length > 0) logins.push(slug);
  }
  return logins;
}

function mentionPattern(botLogin: string): RegExp {
  const alt = botMentionLogins(botLogin)
    .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(`(^|[^A-Za-z0-9_-])@(${alt})(?![A-Za-z0-9_-])`, "gi");
}

export function commentMentionsBot(body: string, botLogin: string): boolean {
  return botLogin.trim().length > 0 && mentionPattern(botLogin).test(body);
}

export function stripBotMentions(body: string, botLogin: string): string {
  if (!botLogin.trim()) return body;
  return body
    .replace(mentionPattern(botLogin), "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function classifyAsk(text: string): AskQuestionParseResult {
  if (text.length === 0) return { kind: "missing" };
  if (text.length > MAX_ASK_QUESTION_CHARS) return { kind: "too_long" };
  return { kind: "ok", question: text };
}

export function parseAskQuestionResult(body: string): AskQuestionParseResult {
  const match = firstNonEmptyLine(body).match(ASK_COMMAND_RE);
  if (!match) return { kind: "not_ask" };
  let rest = (match[1] ?? "").trim();
  if (
    (rest.startsWith('"') && rest.endsWith('"')) ||
    (rest.startsWith("'") && rest.endsWith("'"))
  ) {
    rest = rest.slice(1, -1).trim();
  }
  return classifyAsk(rest);
}

export function parseAskQuestion(body: string, botLogin?: string): AskQuestionParseResult {
  const result = parseAskQuestionResult(body);
  if (result.kind !== "not_ask" || !botLogin) return result;
  return commentMentionsBot(body, botLogin)
    ? classifyAsk(stripBotMentions(body, botLogin))
    : { kind: "not_ask" };
}

export function reviewAuthorTrust(pr: {
  readonly author_association?: string | null;
  readonly head: { readonly repo?: { readonly id?: number | null } | null };
  readonly base?: { readonly repo?: { readonly id?: number | null } | null };
}): ReviewAuthorTrust {
  if (!pr.author_association || pr.head.repo == null) return "awaiting_approval";
  const headId = pr.head.repo.id;
  const baseId = pr.base?.repo?.id;
  if (headId != null && baseId != null && headId === baseId) return "trusted";
  const assoc = pr.author_association.toUpperCase();
  if (REVIEW_TRUSTED_AUTHOR_ASSOCIATIONS.has(assoc)) return "trusted";
  return REVIEW_WORKFLOW_START_UNGATED_ASSOCIATIONS.has(assoc)
    ? "awaiting_maintainer_approval"
    : "awaiting_approval";
}

export function isSlashAssociationAllowed(
  allowed: ReadonlySet<string>,
  association: string | null | undefined,
): boolean {
  return (
    allowed.has("*") ||
    (association != null && association.length > 0 && allowed.has(association.toUpperCase()))
  );
}
