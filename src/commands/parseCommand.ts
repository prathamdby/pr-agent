import {
  MAX_ASK_QUESTION_CHARS,
  REVIEW_TRUSTED_AUTHOR_ASSOCIATIONS,
  askQuestionTooLongHint,
} from "../settings/index.ts";

export const ASK_QUESTION_TOO_LONG_HINT = askQuestionTooLongHint();

const SLASH_COMMAND_RE = /^\/([a-z0-9-]+)(?:\s|$)/;
const REVIEW_FORCE_RE = /^\/review\s+force(?:\s|$)/;
const ASK_COMMAND_RE = /^\/ask(?:\s+(.*))?$/;
const DISMISS_COMMAND_RE = /^\/dismiss(?:\s+(.*))?$/;
const FINDING_ID_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export type AskQuestionParseResult =
  | { readonly kind: "ok"; readonly question: string }
  | { readonly kind: "not_ask" }
  | { readonly kind: "missing" }
  | { readonly kind: "too_long" };

export type DismissCommandParseResult =
  | { readonly kind: "ok"; readonly findingId: string }
  | { readonly kind: "not_dismiss" }
  | { readonly kind: "missing_finding_id" };

export type ReviewAuthorTrust = "trusted" | "awaiting_maintainer_approval" | "awaiting_approval";

function blankPreservingNewlines(segment: string): string {
  return segment.replace(/[^\n]/g, " ");
}

function stripFencedCodeBlocks(body: string): string {
  const lines = body.split("\n");
  const stripped: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  for (const line of lines) {
    if (fenceChar === null) {
      const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (open === null) {
        stripped.push(line);
        continue;
      }
      const marker = open[1] ?? "";
      fenceChar = marker.startsWith("`") ? "`" : "~";
      fenceLength = marker.length;
      stripped.push(blankPreservingNewlines(line));
      continue;
    }
    const candidate = line.replace(/^ {0,3}/, "").trimEnd();
    if (candidate.length >= fenceLength && candidate === fenceChar.repeat(candidate.length)) {
      fenceChar = null;
      fenceLength = 0;
    }
    stripped.push(blankPreservingNewlines(line));
  }
  return stripped.join("\n");
}

function startsBlockConstruct(line: string): boolean {
  if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) return true;
  if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:\s|$)/.test(line)) return true;
  if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) return true;
  if (/^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line)) return true;
  if (/^ {0,3}=+\s*$/.test(line)) return true;
  if (/^ {0,3}<[A-Za-z/!?]/.test(line)) return true;
  return false;
}

function maskBlockquotes(body: string): string {
  const lines = body.split("\n");
  const masked: string[] = [];
  let inBlockquote = false;
  for (const line of lines) {
    if (/^ {0,3}>/.test(line)) {
      inBlockquote = true;
      masked.push(blankPreservingNewlines(line));
      continue;
    }
    if (inBlockquote) {
      if (/^\s*$/.test(line) || startsBlockConstruct(line)) {
        inBlockquote = false;
        masked.push(line);
        continue;
      }
      masked.push(blankPreservingNewlines(line));
      continue;
    }
    masked.push(line);
  }
  return masked.join("\n");
}

export function stripMarkdownForCommands(body: string): string {
  let text = body.replace(/<!--[\s\S]*?-->/g, blankPreservingNewlines);
  text = maskBlockquotes(text);
  text = stripFencedCodeBlocks(text);
  return text.replace(/(`+)([\s\S]*?)\1/g, blankPreservingNewlines);
}

function firstActiveLine(body: string): {
  readonly maskedLine: string;
  readonly originalLine: string;
} | null {
  const masked = stripMarkdownForCommands(body);
  const match = /^.*\S.*$/m.exec(masked);
  if (match === null) return null;
  const lineIndex = masked.slice(0, match.index).split("\n").length - 1;
  return {
    maskedLine: match[0],
    originalLine: body.split("\n")[lineIndex] ?? "",
  };
}

export function firstNonEmptyLine(text: string): string {
  return text.match(/^.*\S.*$/m)?.[0] ?? "";
}

export function parseSlashCommand(body: string): string | null {
  const active = firstActiveLine(body);
  return active?.maskedLine.match(SLASH_COMMAND_RE)?.[1] ?? null;
}

export function isReviewForceCommand(body: string): boolean {
  const active = firstActiveLine(body);
  return active !== null && REVIEW_FORCE_RE.test(active.maskedLine);
}

export function parseDismissCommand(body: string): DismissCommandParseResult {
  const active = firstActiveLine(body);
  if (active === null) return { kind: "not_dismiss" };
  const match = active.maskedLine.match(DISMISS_COMMAND_RE);
  if (match === null) return { kind: "not_dismiss" };
  const findingId = (match[1] ?? "").trim();
  if (findingId.length === 0 || !FINDING_ID_TOKEN_RE.test(findingId)) {
    return { kind: "missing_finding_id" };
  }
  return { kind: "ok", findingId };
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
  return new RegExp(`(^|[^A-Za-z0-9._%+-])@(${alt})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`, "gi");
}

export function commentMentionsBot(body: string, botLogin: string): boolean {
  if (botLogin.trim().length === 0) return false;
  return mentionPattern(botLogin).test(stripMarkdownForCommands(body));
}

export function stripBotMentions(body: string, botLogin: string): string {
  if (!botLogin.trim()) return body;
  const masked = stripMarkdownForCommands(body);
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  for (const match of masked.matchAll(mentionPattern(botLogin))) {
    const leading = match[1] ?? "";
    ranges.push({
      start: match.index + leading.length,
      end: match.index + match[0].length,
    });
  }
  let stripped = "";
  let cursor = 0;
  for (const range of ranges) {
    stripped += body.slice(cursor, range.start);
    cursor = range.end;
  }
  stripped += body.slice(cursor);
  return stripped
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
  const active = firstActiveLine(body);
  if (active === null || !ASK_COMMAND_RE.test(active.maskedLine)) return { kind: "not_ask" };
  const match = active.originalLine.match(ASK_COMMAND_RE);
  if (match === null) return { kind: "not_ask" };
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
  if (!pr.author_association || pr.head.repo == null) return "awaiting_maintainer_approval";
  const headId = pr.head.repo.id;
  const baseId = pr.base?.repo?.id;
  if (headId != null && baseId != null && headId === baseId) return "trusted";
  const assoc = pr.author_association.toUpperCase();
  return REVIEW_TRUSTED_AUTHOR_ASSOCIATIONS.has(assoc) ? "trusted" : "awaiting_maintainer_approval";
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
