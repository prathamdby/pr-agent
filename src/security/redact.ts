import {
  BOT_SECRET_PATTERNS,
  MAX_LOG_MESSAGE_LEN,
  MAX_LOG_REDACTION_SCAN_LEN,
  type Config,
} from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import {
  createSecretRegistry,
  processSecretRegistry,
  registerConfigSecrets,
} from "./secretRegistry.ts";

const CIRCULAR = "[circular]";
const UNSUPPORTED = "[unsupported]";
const MAX_DEPTH = 32;
const NUL = String.fromCharCode(0);
const MIN_SECRET_MATCH_LEN = 6;
const SENSITIVE_KEY_CACHE_LIMIT = 2_048;
const PARTIAL_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\bxox(?:[a-z]-|e\.)[A-Za-z0-9.-]+/gi,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bph[cx]_[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:]+:[^\s@]+@\S*/gi,
  /\bhttps?:\/\/[^\s:@/]+:[^\s@/]+@\S*/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];
const OUTBOUND_SECRET_PATTERNS: readonly RegExp[] = [
  ...BOT_SECRET_PATTERNS,
  ...EXTRA_SECRET_PATTERNS,
  PARTIAL_PRIVATE_KEY_RE,
];
const OUTBOUND_SECRET_PRECHECK_RE = new RegExp(
  OUTBOUND_SECRET_PATTERNS.map((pattern) => `(?:${pattern.source})`).join("|"),
  "i",
);
const HIGH_CONFIDENCE_SECRET_PATTERNS: readonly RegExp[] = [
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bghs_(?:[A-Za-z0-9._-]*\.[A-Za-z0-9._-]+|[A-Za-z0-9]{20,}\b)/,
  /\bgh[oru]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{10,}\b/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bph[cx]_[A-Za-z0-9_-]{8,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bxox(?:[a-z]-|e\.)[A-Za-z0-9.-]+/i,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:]+:[^\s@]+@\S*/i,
  /\bhttps?:\/\/[^\s:@/]+:[^\s@/]+@\S*/i,
  /\bAuthorization["']?\s*:\s*(?:["'`]?\s*(?:Basic|Bearer|Token|Digest)\s+[A-Za-z0-9._~+/=-]{8,}|["'`][A-Za-z0-9._~+/=-]{12,}["'`])/i,
  /\b(?:verification|one[- ]time|2fa|mfa|security|auth(?:entication)?)\s+code\s*(?:[:=]|is)\s*\d{4,8}\b/i,
  /\b(?:otp|passcode)\s*(?:[:=]|is)\s*\d{4,8}\b/i,
];

const CREDENTIAL_KEYWORD_PRECHECK_RE = /(?:password|passwd|secret|token|key|bearer|database_url)/i;
const CREDENTIAL_ASSIGNMENT_PATTERNS: readonly RegExp[] = [
  /\b(?:DATABASE_URL|(?:OPENAI|ANTHROPIC|GOOGLE_GENERATIVE_AI|CURSOR)_API_KEY|AWS_SECRET_ACCESS_KEY)\s*[=:]\s*["']?(?<value>[A-Za-z0-9_./:@+-]{12,})/gi,
  /\bBearer\s+(?<value>[A-Za-z0-9._~+/=-]{16,})/gi,
  /\b[A-Za-z0-9_-]{0,64}(?:token|password|passwd|secret|api[_-]?key)["']?\s*[=:]\s*["'`](?<value>[^"'`\s${}]{6,})["'`]/gi,
  /\b[A-Za-z0-9_-]{0,64}(?:secret|private)[_-]?key["']?\s*[=:]\s*["'`](?<value>(?=[^"'`]*\d)[^"'`\s${}]{8,})["'`]/gi,
];
const UNQUOTED_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /^[+ -]?[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]{0,63}_)?(?:PASSWORD|PASSWD|SECRET|SECRET_KEY|TOKEN|API_?KEY)[ \t]*=[ \t]*(?<value>[A-Za-z0-9!@#%^&*+=_-]{8,})[ \t]*(?:#.*)?$/gm,
  /^[+ -]?[ \t]*(?:-[ \t]+)?(?:[a-z0-9]{1,32}[_-]){0,8}(?:password|passwd|client[_-]secret|secret[_-]key|api[_-]key):[ \t]+(?<value>[A-Za-z0-9!@#%^&*+=_-]{8,})[ \t]*(?:#.*)?$/gm,
];
const PLACEHOLDER_VALUE_RE =
  /^(?:<[^<>]*>|\[redacted\]|[x*.]+|(?:(?:test|fake|mock|dummy|example|sample|placeholder|your|my|change[_-]?me|redacted|here|token|password|passwd|secret|api|key|client|access|refresh|auth|value)[_-]?)+)$/i;
const ENV_REFERENCE_RE =
  /^(?:[A-Z]+(?:_[A-Z0-9]+)+|(?:process\.env|import\.meta\.env|os\.environ|env|config|cfg|settings)\.[\w.]+)$/;
const IDENTIFIER_VALUE_RE = /^[A-Za-z]+(?:[_-][A-Za-z0-9]+)+$/;

function isLiteralCredential(value: string): boolean {
  return !PLACEHOLDER_VALUE_RE.test(value) && !ENV_REFERENCE_RE.test(value);
}

function isUnquotedLiteralCredential(value: string): boolean {
  return (
    /[a-z]/.test(value) &&
    /\d/.test(value) &&
    !IDENTIFIER_VALUE_RE.test(value) &&
    isLiteralCredential(value)
  );
}

function matchesCredential(
  text: string,
  pattern: RegExp,
  isSecretValue: (value: string) => boolean,
): boolean {
  for (const match of text.matchAll(pattern)) {
    if (isSecretValue(match.groups?.value ?? "")) return true;
  }
  return false;
}

function redactCredentialPattern(
  text: string,
  pattern: RegExp,
  isSecretValue: (value: string) => boolean,
): string {
  return text.replace(pattern, (...args: unknown[]) => {
    const match = typeof args[0] === "string" ? args[0] : "";
    const maybeGroups = args[args.length - 1];
    const value =
      isRecord(maybeGroups) && typeof maybeGroups.value === "string" ? maybeGroups.value : "";
    if (value.length === 0 || !isSecretValue(value)) return match;
    const idx = match.lastIndexOf(value);
    if (idx < 0) return match;
    return `${match.slice(0, idx)}[redacted]${match.slice(idx + value.length)}`;
  });
}

let defaultRedactPii = false;

export function setDefaultPiiRedaction(enabled: boolean) {
  defaultRedactPii = enabled;
}

const CREDIT_CARD_RE = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const CREDIT_CARD_HINT_RE = /\d{4}[\s-]?\d{4}/;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/g;
const IPV4_RE = /\b(?!0\.0\.0\.0\b)(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?\(?\d{1,4}\)?|\(\d{1,4}\))(?:[\s.-]?\d{2,4}){2,4}\b/g;
const IBAN_RE =
  /\b[A-Z]{2}\d{2}[\s-]?[\dA-Z]{4}[\s-]?[\dA-Z]{4}[\s-]?[\dA-Z]{4}[\s-]?[\dA-Z]{0,4}[\s-]?[\dA-Z]{0,4}[\s-]?[\dA-Z]{0,4}\b/g;
const IBAN_HINT_RE = /[A-Z]{2}\d{2}/;
const HAS_DIGIT_RE = /\d/;

const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "header",
  "headers",
  "password",
  "passwd",
  "secret",
  "signature",
  "query",
  "body",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "apitoken",
  "apikey",
  "privatekey",
  "clientsecret",
  "secretkey",
  "credential",
  "credentials",
  "connectionstring",
  "databaseurl",
]);

const SENSITIVE_SUFFIXES = [
  "token",
  "password",
  "passwd",
  "secret",
  "apikey",
  "apitoken",
  "privatekey",
  "clientsecret",
  "secretkey",
  "credential",
  "credentials",
  "connectionstring",
  "databaseurl",
  "authorization",
];

export const TRACE_PRESERVED_KEYS: ReadonlySet<string> = new Set();

const sensitiveKeyCache = new Map<string, boolean>();

function isSensitiveKey(key: string): boolean {
  const cached = sensitiveKeyCache.get(key);
  if (cached !== undefined) return cached;
  const norm = key.replaceAll(/[_-]/g, "").toLowerCase();
  const sensitive =
    SENSITIVE_KEYS.has(norm) ||
    SENSITIVE_SUFFIXES.some((suffix) => norm.length > suffix.length && norm.endsWith(suffix));
  if (sensitiveKeyCache.size >= SENSITIVE_KEY_CACHE_LIMIT) sensitiveKeyCache.clear();
  sensitiveKeyCache.set(key, sensitive);
  return sensitive;
}

function shouldRedactKey(
  key: string,
  redactKeys: boolean,
  preserveKeys?: ReadonlySet<string>,
): boolean {
  if (!redactKeys) return false;
  if (preserveKeys?.has(key.replaceAll(/[_-]/g, "").toLowerCase())) return false;
  return isSensitiveKey(key);
}

function setProp(target: Record<string, unknown>, key: string, value: unknown) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    });
    return;
  }
  target[key] = value;
}

export function redactSecrets(text: string): string {
  if (text.length < MIN_SECRET_MATCH_LEN) return text;
  let out = processSecretRegistry.redact(text);
  if (OUTBOUND_SECRET_PRECHECK_RE.test(out)) {
    for (const pattern of OUTBOUND_SECRET_PATTERNS) {
      out = out.replace(pattern, "[redacted]");
    }
  }
  if (CREDENTIAL_KEYWORD_PRECHECK_RE.test(out)) {
    for (const pattern of CREDENTIAL_ASSIGNMENT_PATTERNS) {
      out = redactCredentialPattern(out, pattern, isLiteralCredential);
    }
    for (const pattern of UNQUOTED_CREDENTIAL_PATTERNS) {
      out = redactCredentialPattern(out, pattern, isUnquotedLiteralCredential);
    }
  }
  return out;
}

export function redactOutboundSecrets(text: string): string {
  return redactSecrets(text);
}

export function containsHighConfidenceSecret(text: string): boolean {
  if (text.length < MIN_SECRET_MATCH_LEN) return false;
  return (
    HIGH_CONFIDENCE_SECRET_PATTERNS.some((pattern) => pattern.test(text)) ||
    CREDENTIAL_ASSIGNMENT_PATTERNS.some((pattern) =>
      matchesCredential(text, pattern, isLiteralCredential),
    ) ||
    UNQUOTED_CREDENTIAL_PATTERNS.some((pattern) =>
      matchesCredential(text, pattern, isUnquotedLiteralCredential),
    )
  );
}

export function redactPii(text: string): string {
  if (text.length < 5) return text;
  let out = text;
  if (out.includes("@")) {
    out = out.replace(EMAIL_RE, (match) => {
      if (match.indexOf("@") < 1) return "***@***";
      return `${match[0]}***@***${match.slice(match.lastIndexOf("."))}`;
    });
  }
  if (!HAS_DIGIT_RE.test(out)) return out;
  if (out.length >= 7 && out.includes(".")) {
    out = out.replace(IPV4_RE, (match) => `***.***.***.${match.split(".").pop() ?? ""}`);
  }
  if (out.includes("+") || out.includes("(")) {
    out = out.replace(PHONE_RE, (match) => {
      const digits = match.replace(/[^\d]/g, "");
      if (match.startsWith("+") && digits.length > 4) {
        const ccMatch = match.match(/^\+\d{1,3}/);
        return `${ccMatch ? ccMatch[0] : "+"}******${digits.slice(-2)}`;
      }
      if (digits.length > 2) return `${"*".repeat(digits.length - 2)}${digits.slice(-2)}`;
      return "***";
    });
  }
  if (out.length >= 16) {
    if (IBAN_HINT_RE.test(out)) {
      out = out.replace(IBAN_RE, (match) => {
        const clean = match.replace(/[\s-]/g, "");
        return `${clean.slice(0, 4)}****${clean.slice(-3)}`;
      });
    }
    if (CREDIT_CARD_HINT_RE.test(out)) {
      out = out.replace(CREDIT_CARD_RE, (match) => `****${match.replace(/[\s-]/g, "").slice(-4)}`);
    }
  }
  return out;
}

function applyStringRedaction(
  text: string,
  includePii: boolean,
  custom?: (text: string) => string,
): string {
  const noSecrets = custom ? redactOutboundSecrets(custom(text)) : redactOutboundSecrets(text);
  return includePii ? redactPii(noSecrets) : noSecrets;
}

const LOG_REDACTION_SCAN_LIMIT = MAX_LOG_REDACTION_SCAN_LEN * 2;
const LOG_REDACTION_TOKEN_LOOKAHEAD = MAX_LOG_MESSAGE_LEN;
const WHITESPACE_RE = /\s/;
const TRUNCATED_SECRET_TAIL_PATTERNS: readonly RegExp[] = [
  /\b(?:mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:]+:[^\s@]*$/gi,
  /\bhttps?:\/\/[^\s:@/]+:[^\s@/]*$/gi,
  /\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?$/g,
  /\bghs_[A-Za-z0-9._-]*$/g,
];

export function sanitizeLogMessage(raw: string): string {
  let end = raw.length;
  let cutMidToken = false;
  if (raw.length > LOG_REDACTION_SCAN_LIMIT) {
    end = LOG_REDACTION_SCAN_LIMIT;
    if (!WHITESPACE_RE.test(raw.charAt(end - 1))) {
      const maxEnd = Math.min(raw.length, LOG_REDACTION_SCAN_LIMIT + LOG_REDACTION_TOKEN_LOOKAHEAD);
      while (end < maxEnd && !WHITESPACE_RE.test(raw.charAt(end))) {
        end += 1;
      }
      cutMidToken = end < raw.length && !WHITESPACE_RE.test(raw.charAt(end));
    }
  }
  let clean = (end === raw.length ? raw : raw.slice(0, end)).replaceAll(NUL, "");
  if (cutMidToken && clean.length > 0 && !WHITESPACE_RE.test(clean.charAt(clean.length - 1))) {
    let lastWs = clean.length - 1;
    while (lastWs >= 0 && !WHITESPACE_RE.test(clean.charAt(lastWs))) {
      lastWs -= 1;
    }
    if (clean.length - (lastWs + 1) < MAX_LOG_MESSAGE_LEN) {
      clean = clean.slice(0, lastWs + 1);
    }
  }
  let redacted = redactOutboundSecrets(clean);
  if (cutMidToken && redacted.length > 0) {
    for (const pattern of TRUNCATED_SECRET_TAIL_PATTERNS) {
      redacted = redacted.replace(pattern, "[redacted]");
    }
  }
  return redacted.slice(0, MAX_LOG_MESSAGE_LEN);
}

export function createSecretRedactor(
  cfg: Pick<Config, "github" | "models" | "webhook" | "runtime" | "posthog">,
) {
  const localRegistry = createSecretRegistry();
  const addSecret = (value: string | undefined) => {
    if (!value) return;
    localRegistry.register(value);
    processSecretRegistry.register(value);
  };
  registerConfigSecrets(cfg, localRegistry);
  registerConfigSecrets(cfg, processSecretRegistry);
  return {
    addSecret,
    redact(text: string): string {
      return redactSecrets(localRegistry.redact(text));
    },
  };
}

function walkTelemetry(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  includePii: boolean,
  redactKeys: boolean,
  preserveKeys?: ReadonlySet<string>,
  custom?: (text: string) => string,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    const next = applyStringRedaction(value, includePii, custom);
    return { value: next, changed: next !== value };
  }
  if (value == null || typeof value === "boolean") return { value, changed: false };
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? { value, changed: false }
      : { value: String(value), changed: true };
  }
  if (typeof value === "bigint") return { value: value.toString(), changed: true };
  if (typeof value === "symbol") {
    return {
      value:
        value.description === undefined
          ? "Symbol"
          : `Symbol(${applyStringRedaction(value.description, includePii, custom)})`,
      changed: true,
    };
  }
  if (typeof value === "function" || typeof value !== "object") {
    return { value: UNSUPPORTED, changed: true };
  }
  if (seen.has(value)) return { value: CIRCULAR, changed: true };
  if (depth >= MAX_DEPTH) return { value: UNSUPPORTED, changed: true };
  if (value instanceof Date) {
    return {
      value: Number.isNaN(value.getTime())
        ? "[invalid date]"
        : applyStringRedaction(value.toISOString(), includePii, custom),
      changed: true,
    };
  }
  if (value instanceof URL || value instanceof RegExp) {
    return { value: applyStringRedaction(value.toString(), includePii, custom), changed: true };
  }
  if (value instanceof Map || value instanceof Set) return { value: UNSUPPORTED, changed: true };

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let next: unknown[] | undefined;
      for (let i = 0; i < value.length; i += 1) {
        const res = walkTelemetry(
          value[i],
          seen,
          depth + 1,
          includePii,
          redactKeys,
          preserveKeys,
          custom,
        );
        if (next === undefined) {
          if (res.changed) {
            next = value.slice(0, i);
            next.push(res.value);
          }
        } else {
          next.push(res.value);
        }
      }
      return next !== undefined ? { value: next, changed: true } : { value, changed: false };
    }
    if (value instanceof Error) {
      const next: Record<string, unknown> = {};
      setProp(
        next,
        "name",
        applyStringRedaction(
          typeof value.name === "string" ? value.name : "Error",
          includePii,
          custom,
        ),
      );
      setProp(
        next,
        "message",
        applyStringRedaction(
          typeof value.message === "string" ? value.message : "",
          includePii,
          custom,
        ),
      );
      if (typeof value.stack === "string")
        setProp(next, "stack", applyStringRedaction(value.stack, includePii, custom));
      if ("cause" in value)
        setProp(
          next,
          "cause",
          walkTelemetry(value.cause, seen, depth + 1, includePii, redactKeys, preserveKeys, custom)
            .value,
        );
      for (const key of Object.keys(value)) {
        if (key === "name" || key === "message" || key === "stack" || key === "cause") continue;
        setProp(
          next,
          key,
          shouldRedactKey(key, redactKeys, preserveKeys)
            ? "[redacted]"
            : walkTelemetry(
                Reflect.get(value, key),
                seen,
                depth + 1,
                includePii,
                redactKeys,
                preserveKeys,
                custom,
              ).value,
        );
      }
      return { value: next, changed: true };
    }
    if ("toJSON" in value && typeof Reflect.get(value, "toJSON") === "function") {
      return { value: UNSUPPORTED, changed: true };
    }
    const keys = Object.keys(value);
    let next: Record<string, unknown> | undefined;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i] ?? "";
      if (shouldRedactKey(key, redactKeys, preserveKeys)) {
        if (next === undefined) {
          next = {};
          for (let j = 0; j < i; j += 1) {
            const priorKey = keys[j] ?? "";
            setProp(next, priorKey, Reflect.get(value, priorKey));
          }
        }
        setProp(next, key, "[redacted]");
        continue;
      }
      const res = walkTelemetry(
        Reflect.get(value, key),
        seen,
        depth + 1,
        includePii,
        redactKeys,
        preserveKeys,
        custom,
      );
      if (next === undefined) {
        if (res.changed) {
          next = {};
          for (let j = 0; j < i; j += 1) {
            const priorKey = keys[j] ?? "";
            setProp(next, priorKey, Reflect.get(value, priorKey));
          }
          setProp(next, key, res.value);
        }
      } else {
        setProp(next, key, res.value);
      }
    }
    return next !== undefined ? { value: next, changed: true } : { value, changed: false };
  } catch {
    return { value: UNSUPPORTED, changed: true };
  } finally {
    seen.delete(value);
  }
}

export type TelemetrySanitizeOptions = {
  readonly redactPii?: boolean;
  readonly redactKeys?: boolean;
  readonly preserveKeys?: ReadonlySet<string>;
  readonly redactString?: (text: string) => string;
};

function resolveIncludePii(options?: TelemetrySanitizeOptions): boolean {
  return options?.redactPii ?? defaultRedactPii;
}

export function sanitizeTelemetryString(value: string, options?: TelemetrySanitizeOptions): string {
  return applyStringRedaction(value, resolveIncludePii(options), options?.redactString);
}

export function sanitizeTelemetryValue(
  value: unknown,
  options?: TelemetrySanitizeOptions,
): unknown {
  const includePii = resolveIncludePii(options);
  const redactKeys = options?.redactKeys ?? true;
  const preserveKeys = options?.preserveKeys;
  const custom = options?.redactString;
  if (typeof value === "string") return applyStringRedaction(value, includePii, custom);
  if (value == null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol") {
    return value.description === undefined
      ? "Symbol"
      : `Symbol(${applyStringRedaction(value.description, includePii, custom)})`;
  }
  if (typeof value !== "object") return UNSUPPORTED;
  return walkTelemetry(value, new WeakSet(), 0, includePii, redactKeys, preserveKeys, custom).value;
}

export function sanitizeTelemetryRecord(
  value: Record<string, unknown> | undefined,
  options?: TelemetrySanitizeOptions,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const sanitized = sanitizeTelemetryValue(value, options);
  return isRecord(sanitized) ? sanitized : {};
}

export function sanitizeTelemetryRecordChanges(
  value: Record<string, unknown>,
  options?: TelemetrySanitizeOptions & { readonly skipKey?: string },
): Record<string, unknown> | null {
  const includePii = resolveIncludePii(options);
  const redactKeys = options?.redactKeys ?? true;
  const preserveKeys = options?.preserveKeys;
  const custom = options?.redactString;
  const skipKey = options?.skipKey;
  const seen = new WeakSet<object>();
  seen.add(value);
  let updates: Record<string, unknown> | null = null;
  for (const key of Object.keys(value)) {
    if (key === skipKey) continue;
    if (shouldRedactKey(key, redactKeys, preserveKeys)) {
      updates ??= {};
      setProp(updates, key, "[redacted]");
      continue;
    }
    const raw = Reflect.get(value, key);
    const res = walkTelemetry(raw, seen, 1, includePii, redactKeys, preserveKeys, custom);
    if (res.changed) {
      updates ??= {};
      setProp(updates, key, res.value);
    }
  }
  return updates;
}

export type PostHogEventMessage = {
  readonly properties?: Record<string | number, unknown> | null;
  readonly [key: string]: unknown;
};

export function sanitizePostHogEvent(
  event: PostHogEventMessage | null,
  options?: TelemetrySanitizeOptions,
): PostHogEventMessage | null {
  if (event == null) return null;
  const sanitized = sanitizeTelemetryValue(event, options);
  return isRecord(sanitized) && (sanitized.properties == null || isRecord(sanitized.properties))
    ? sanitized
    : { properties: {} };
}
