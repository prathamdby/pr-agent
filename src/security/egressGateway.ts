import type { EgressGateway, EgressSurface, SecretRegistry } from "./contracts.ts";
import { redactSecrets, sanitizeTelemetryRecord, sanitizeTelemetryString } from "./redact.ts";
import { processSecretRegistry } from "./secretRegistry.ts";

const ARTIFACT_NON_SECRET_SCHEMA_KEYS: ReadonlySet<string> = new Set(["body", "query"]);

const ALLOWED_MARKDOWN_HTTPS_HOSTS: Readonly<Record<string, true>> = {
  "github.com": true,
  "docs.github.com": true,
  "developer.mozilla.org": true,
  "nodejs.org": true,
  "typescriptlang.org": true,
  "www.typescriptlang.org": true,
  "tc39.es": true,
  "datatracker.ietf.org": true,
  "owasp.org": true,
  "cwe.mitre.org": true,
  "react.dev": true,
  "postgresql.org": true,
  "www.postgresql.org": true,
};

const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_AND_BREAK_RUN_RE = /[\r\n\u2028\u2029\p{Cc}]+/gu;
const SCRIPT_BLOCK_RE = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const STYLE_BLOCK_RE = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
const HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?\s*\/?>/g;
const HTML_COMMENT_OPEN_RE = /<!--/g;
const HTML_COMMENT_ESCAPED_CLOSE_RE = /&lt;!--([\s\S]*?)-->/g;
const STRAY_TAG_OPEN_RE = /<(?=[!/A-Za-z?])/g;
const MENTION_RE =
  /(^|[^A-Za-z0-9_.\-+`])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]+)?)/g;
const ISSUE_CLOSE_KEYWORD_RE =
  /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(:?\s+)(#[0-9]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+|https:\/\/github\.com\/[^\s)]+\/(?:issues|pull)\/[0-9]+)/gi;
const REF_DEF_LINE_RE = /^((?:[ ]{0,3}>[ ]?)*[ ]{0,3}\[[^\]]+\]:[ \t]*)(\S+)(.*)$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;

function stripAngleBrackets(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractTargetUrl(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    return close > 0 ? trimmed.slice(1, close).trim() : trimmed;
  }
  const firstWs = trimmed.search(/\s/);
  return firstWs < 0 ? trimmed : trimmed.slice(0, firstWs);
}

export function isAllowedOutboundMarkdownUrl(rawUrl: string): boolean {
  const candidate = stripAngleBrackets(rawUrl);
  if (candidate.length === 0 || CONTROL_CHARS_RE.test(candidate)) return false;
  if (candidate.startsWith("//")) return false;
  if (
    candidate.startsWith("#") ||
    candidate.startsWith("/") ||
    candidate.startsWith("./") ||
    candidate.startsWith("../")
  ) {
    return !candidate.includes(":");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  return Object.hasOwn(ALLOWED_MARKDOWN_HTTPS_HOSTS, host);
}

export function sanitizeCiSummaryUrl(
  rawUrl: string | undefined,
  registry: SecretRegistry = processSecretRegistry,
): string | undefined {
  if (rawUrl == null) return undefined;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_RE.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  const serialized = parsed.toString();
  const redacted = redactSecrets(registry.redact(serialized));
  if (redacted !== serialized || redacted.includes("[redacted]")) return undefined;
  return serialized;
}

function backtickRunLength(text: string, start: number): number {
  let runLength = 0;
  while (start + runLength < text.length && text[start + runLength] === "`") runLength += 1;
  return runLength;
}

function findInlineCodeEnd(text: string, openIndex: number): number {
  const tickCount = backtickRunLength(text, openIndex);
  if (tickCount === 0) return -1;
  const delimiter = "`".repeat(tickCount);
  const close = text.indexOf(delimiter, openIndex + tickCount);
  return close < 0 ? -1 : close + tickCount;
}

function skipInlineCode(text: string, index: number): number {
  const codeEnd = findInlineCodeEnd(text, index);
  return codeEnd >= 0 ? codeEnd - 1 : index + backtickRunLength(text, index) - 1;
}

function findClosingBracket(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") {
      i = skipInlineCode(text, i);
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(text: string, openIndex: number): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "`") {
      i = skipInlineCode(text, i);
      continue;
    }
    if (inQuote !== null) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function sanitizeInlineLinksAndImages(text: string, registry: SecretRegistry): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      const codeEnd = findInlineCodeEnd(text, i);
      if (codeEnd >= 0) {
        out += text.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
      const runLength = backtickRunLength(text, i);
      out += text.slice(i, i + runLength);
      i += runLength;
      continue;
    }
    const isImage = text[i] === "!" && text[i + 1] === "[";
    const isLink = text[i] === "[";
    if (isImage) {
      const bracketStart = i + 1;
      const bracketEnd = findClosingBracket(text, bracketStart);
      if (bracketEnd > bracketStart) {
        let end = bracketEnd + 1;
        if (text[bracketEnd + 1] === "(") {
          const parenEnd = findClosingParen(text, bracketEnd + 1);
          if (parenEnd > bracketEnd + 1) end = parenEnd + 1;
        } else if (text[bracketEnd + 1] === "[") {
          const refEnd = findClosingBracket(text, bracketEnd + 1);
          if (refEnd > bracketEnd + 1) end = refEnd + 1;
        }
        i = end;
        continue;
      }
      out += "!";
      i += 1;
      continue;
    }
    if (isLink) {
      const bracketEnd = findClosingBracket(text, i);
      if (bracketEnd > i && text[bracketEnd + 1] === "(") {
        const parenEnd = findClosingParen(text, bracketEnd + 1);
        if (parenEnd > bracketEnd + 1) {
          const label = text.slice(i + 1, bracketEnd);
          const rawTarget = text.slice(bracketEnd + 2, parenEnd);
          const url = extractTargetUrl(rawTarget);
          const redactedUrl = redactSecrets(registry.redact(url));
          if (isAllowedOutboundMarkdownUrl(url) && redactedUrl === url) {
            const cleanLabel = sanitizeInlineLinksAndImages(label, registry);
            out += `[${cleanLabel}](${rawTarget.trim()})`;
          } else {
            out += sanitizeInlineLinksAndImages(label, registry);
          }
          i = parenEnd + 1;
          continue;
        }
      }
    }
    out += text[i] ?? "";
    i += 1;
  }
  return out;
}

function applyHtmlRules(segment: string): string {
  return segment
    .replace(HTML_COMMENT_ESCAPED_CLOSE_RE, "&lt;!--$1--&gt;")
    .replace(SCRIPT_BLOCK_RE, "")
    .replace(STYLE_BLOCK_RE, "")
    .replace(HTML_TAG_RE, "")
    .replace(STRAY_TAG_OPEN_RE, "&lt;");
}

function neutralizeProseMentionsAndClosers(segment: string): string {
  return segment.replace(MENTION_RE, "$1`@$2`").replace(ISSUE_CLOSE_KEYWORD_RE, "`$1$2$3`");
}

function mapNonCodeSegments(text: string, transform: (prose: string) => string): string {
  let out = "";
  let proseStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    const codeEnd = findInlineCodeEnd(text, i);
    if (codeEnd < 0) {
      i += backtickRunLength(text, i);
      continue;
    }
    if (i > proseStart) out += transform(text.slice(proseStart, i));
    out += text.slice(i, codeEnd);
    i = codeEnd;
    proseStart = i;
  }
  if (proseStart < text.length) out += transform(text.slice(proseStart));
  return out;
}

function sanitizeProseSegment(segment: string, registry: SecretRegistry): string {
  const htmlSafe = applyHtmlRules(segment);
  const linkSafe = sanitizeInlineLinksAndImages(htmlSafe, registry);
  return neutralizeProseMentionsAndClosers(linkSafe);
}

function sanitizeProseChunkPreservingInlineCode(chunk: string, registry: SecretRegistry): string {
  const htmlSafe = mapNonCodeSegments(chunk, applyHtmlRules);
  const linkSafe = sanitizeInlineLinksAndImages(htmlSafe, registry);
  return mapNonCodeSegments(linkSafe, neutralizeProseMentionsAndClosers);
}

function sanitizeProseBlock(lines: readonly string[], registry: SecretRegistry): string {
  const filteredLines = lines.map((line) => {
    const defMatch = REF_DEF_LINE_RE.exec(line);
    if (defMatch != null) {
      const targetUrl = defMatch[2] ?? "";
      const redactedUrl = redactSecrets(registry.redact(targetUrl));
      if (!isAllowedOutboundMarkdownUrl(targetUrl) || redactedUrl !== targetUrl) return "";
    }
    return line;
  });
  const sanitized = sanitizeProseChunkPreservingInlineCode(filteredLines.join("\n"), registry);
  return sanitized
    .split("\n")
    .map((line) => {
      if (line.startsWith("/")) return ` ${line}`;
      if (/^[ \t]+\//.test(line)) return ` /${line.replace(/^[ \t]+\//, "")}`;
      return line;
    })
    .join("\n");
}

function isClosingFence(line: string, markerChar: string, markerLen: number): boolean {
  const trimmed = line.replace(/^[ ]{0,3}/, "").trimEnd();
  if (trimmed.length < markerLen) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== markerChar) return false;
  }
  return true;
}

export function sanitizeGithubMarkdown(
  text: string,
  registry: SecretRegistry = processSecretRegistry,
): string {
  const base = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(HTML_COMMENT_OPEN_RE, "&lt;!--");
  const lines = base.split("\n");
  const output: string[] = [];
  let proseBuffer: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    output.push(sanitizeProseBlock(proseBuffer, registry));
    proseBuffer = [];
  };

  for (const line of lines) {
    if (fenceChar === null) {
      const match = FENCE_OPEN_RE.exec(line);
      if (match != null) {
        const marker = match[1] ?? "";
        const ch = marker[0] ?? "`";
        const rest = line.slice(match[0].length);
        if (ch !== "`" || !rest.includes("`")) {
          flushProse();
          fenceChar = ch;
          fenceLen = marker.length;
          output.push(line);
          continue;
        }
      }
      proseBuffer.push(line);
      continue;
    }
    output.push(line);
    if (isClosingFence(line, fenceChar, fenceLen)) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  flushProse();
  return redactSecrets(registry.redact(output.join("\n"))).replace(HTML_COMMENT_OPEN_RE, "&lt;!--");
}

export function sanitizeGithubTitle(
  text: string,
  registry: SecretRegistry = processSecretRegistry,
): string {
  const base = text.replace(HTML_COMMENT_OPEN_RE, "&lt;!--").replace(CONTROL_AND_BREAK_RUN_RE, " ");
  const sanitized = sanitizeProseSegment(base, registry).replace(/\s+/g, " ").trim();
  return redactSecrets(registry.redact(sanitized)).replace(HTML_COMMENT_OPEN_RE, "&lt;!--");
}

export function sanitizeCiSummaryText(
  text: string,
  registry: SecretRegistry = processSecretRegistry,
): string {
  const base = text.replace(HTML_COMMENT_OPEN_RE, "&lt;!--").replace(CONTROL_AND_BREAK_RUN_RE, " ");
  const sanitized = sanitizeProseSegment(base, registry).replace(/\s+/g, " ").trim();
  return redactSecrets(registry.redact(sanitized)).replace(HTML_COMMENT_OPEN_RE, "&lt;!--");
}

export function createEgressGateway(
  registry: SecretRegistry = processSecretRegistry,
): EgressGateway {
  const redactString = (value: string) => redactSecrets(registry.redact(value));
  return {
    sanitizeText(surface: EgressSurface, text: string): string {
      switch (surface) {
        case "github_markdown":
          return sanitizeGithubMarkdown(text, registry);
        case "github_title":
          return sanitizeGithubTitle(text, registry);
        case "ci_summary":
          return sanitizeCiSummaryText(text, registry);
        case "evlog":
        case "posthog":
          return sanitizeTelemetryString(text, { redactPii: true, redactString });
        case "postgres_artifact":
          return redactString(text);
        default: {
          const exhaustive: never = surface;
          return exhaustive;
        }
      }
    },
    sanitizeRecord<T extends Readonly<Record<string, unknown>>>(
      surface: EgressSurface,
      record: T,
    ): Readonly<Record<string, unknown>> {
      switch (surface) {
        case "evlog":
        case "posthog":
          return (
            sanitizeTelemetryRecord(
              { ...record },
              { redactPii: true, redactKeys: true, redactString },
            ) ?? {}
          );
        case "postgres_artifact":
          return (
            sanitizeTelemetryRecord(
              { ...record },
              {
                redactPii: false,
                redactKeys: true,
                preserveKeys: ARTIFACT_NON_SECRET_SCHEMA_KEYS,
                redactString,
              },
            ) ?? {}
          );
        case "github_markdown":
        case "github_title":
        case "ci_summary":
          return (
            sanitizeTelemetryRecord(
              { ...record },
              {
                redactPii: false,
                redactKeys: true,
                redactString: (value) => this.sanitizeText(surface, value),
              },
            ) ?? {}
          );
        default: {
          const exhaustive: never = surface;
          return exhaustive;
        }
      }
    },
  };
}

export const egressGateway: EgressGateway = createEgressGateway(processSecretRegistry);
