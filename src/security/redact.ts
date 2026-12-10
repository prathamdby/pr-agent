import {
  BOT_SECRET_PATTERNS,
  MAX_LOG_MESSAGE_LEN,
  MAX_LOG_REDACTION_SCAN_LEN,
  type Config,
} from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";

const CIRCULAR = "[circular]";
const UNSUPPORTED = "[unsupported]";
const MAX_DEPTH = 32;
const NUL = String.fromCharCode(0);
const PARTIAL_PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g;
const TRACE_CREDENTIAL_RE =
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|(?:ghs_[A-Za-z0-9._-]+|gh[phorsu]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|npm_[A-Za-z0-9]{36}|sk_(?:live|test)_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]+|xox(?:[a-z]-|e\.)[A-Za-z0-9.-]+|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})|(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:]+:[^\s@]+@/gi;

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

function isSensitiveKey(key: string): boolean {
  const norm = key.replaceAll(/[_-]/g, "").toLowerCase();
  return (
    SENSITIVE_KEYS.has(norm) ||
    SENSITIVE_SUFFIXES.some((suffix) => norm.length > suffix.length && norm.endsWith(suffix))
  );
}

function setProp(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

export function redactOutboundSecrets(text: string): string {
  let out = text;
  for (const pattern of BOT_SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

export function sanitizeLogMessage(raw: string): string {
  const clean = raw.split(NUL).join("");
  const bounded =
    clean.length <= MAX_LOG_REDACTION_SCAN_LEN
      ? clean
      : clean.slice(0, MAX_LOG_REDACTION_SCAN_LEN).replace(PARTIAL_PRIVATE_KEY_RE, "[redacted]");
  return redactOutboundSecrets(bounded).slice(0, MAX_LOG_MESSAGE_LEN);
}

export function createSecretRedactor(
  cfg: Pick<Config, "github" | "models" | "webhook" | "runtime" | "posthog">,
) {
  const secrets = new Set<string>();
  let sorted: string[] = [];
  let dirty = false;
  const addSecret = (value: string | undefined) => {
    if (!value) return;
    const before = secrets.size;
    secrets.add(value);
    secrets.add(JSON.stringify(value).slice(1, -1));
    if (secrets.size !== before) dirty = true;
  };
  [
    cfg.github.privateKey,
    cfg.webhook.secret,
    cfg.runtime.databaseUrl,
    ...Object.values(cfg.models.providerKeys),
    cfg.posthog.projectToken,
  ].forEach(addSecret);
  return {
    addSecret,
    redact(text: string): string {
      if (dirty) {
        sorted = [...secrets].toSorted((a, b) => b.length - a.length);
        dirty = false;
      }
      let out = text;
      for (const secret of sorted) {
        if (out.includes(secret)) out = out.split(secret).join("[redacted]");
      }
      return out.replace(TRACE_CREDENTIAL_RE, "[redacted]");
    },
  };
}

function walkTelemetry(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    const next = redactOutboundSecrets(value);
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
          : `Symbol(${redactOutboundSecrets(value.description)})`,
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
        : redactOutboundSecrets(value.toISOString()),
      changed: true,
    };
  }
  if (value instanceof URL || value instanceof RegExp) {
    return { value: redactOutboundSecrets(value.toString()), changed: true };
  }
  if (value instanceof Map || value instanceof Set) return { value: UNSUPPORTED, changed: true };

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const next: unknown[] = [];
      for (const item of value) {
        const res = walkTelemetry(item, seen, depth + 1);
        if (res.changed) changed = true;
        next.push(res.value);
      }
      return changed ? { value: next, changed: true } : { value, changed: false };
    }
    if (value instanceof Error) {
      const next: Record<string, unknown> = {};
      setProp(
        next,
        "name",
        redactOutboundSecrets(typeof value.name === "string" ? value.name : "Error"),
      );
      setProp(
        next,
        "message",
        redactOutboundSecrets(typeof value.message === "string" ? value.message : ""),
      );
      if (typeof value.stack === "string")
        setProp(next, "stack", redactOutboundSecrets(value.stack));
      if ("cause" in value)
        setProp(next, "cause", walkTelemetry(value.cause, seen, depth + 1).value);
      for (const key of Object.keys(value)) {
        if (key === "name" || key === "message" || key === "stack" || key === "cause") continue;
        setProp(
          next,
          key,
          isSensitiveKey(key)
            ? "[redacted]"
            : walkTelemetry(Reflect.get(value, key), seen, depth + 1).value,
        );
      }
      return { value: next, changed: true };
    }
    if ("toJSON" in value && typeof Reflect.get(value, "toJSON") === "function") {
      return { value: UNSUPPORTED, changed: true };
    }
    const next: Record<string, unknown> = {};
    let changed = false;
    for (const key of Object.keys(value)) {
      if (isSensitiveKey(key)) {
        setProp(next, key, "[redacted]");
        changed = true;
        continue;
      }
      const res = walkTelemetry(Reflect.get(value, key), seen, depth + 1);
      setProp(next, key, res.value);
      changed ||= res.changed;
    }
    return changed ? { value: next, changed: true } : { value, changed: false };
  } catch {
    return { value: UNSUPPORTED, changed: true };
  } finally {
    seen.delete(value);
  }
}

export function sanitizeTelemetryString(value: string): string {
  return redactOutboundSecrets(value);
}

export function sanitizeTelemetryValue(value: unknown): unknown {
  return walkTelemetry(value, new WeakSet(), 0).value;
}

export function sanitizeTelemetryRecord(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const sanitized = sanitizeTelemetryValue(value);
  return isRecord(sanitized) ? sanitized : {};
}

export type PostHogEventMessage = {
  readonly properties?: Record<string | number, unknown> | null;
  readonly [key: string]: unknown;
};

export function sanitizePostHogEvent(
  event: PostHogEventMessage | null,
): PostHogEventMessage | null {
  if (event == null) return null;
  const sanitized = sanitizeTelemetryValue(event);
  return isRecord(sanitized) && (sanitized.properties == null || isRecord(sanitized.properties))
    ? sanitized
    : { properties: {} };
}
