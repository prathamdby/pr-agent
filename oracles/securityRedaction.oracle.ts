/**
 * Outbound text and telemetry may retain ordinary diagnostics, but not
 * recognized credentials, regardless of where the credential is nested.
 *
 * ```ts
 * redactOutboundSecrets("result: 42") // → "result: 42"
 * sanitizeTelemetryValue({ apiKey: "fixture" }) // → { apiKey: "[redacted]" }
 * sanitizeLogMessage("first\0 second") // → "first second"
 * ```
 *
 * For every supported credential embedded in a diagnostic, redaction must
 * replace it and a second pass must leave the safe result unchanged.
 * For every telemetry record built from the same diagnostics, nesting,
 * error causes, diagnostic field names, and cycles must not expose secrets
 * or suppress safe siblings.
 * Authority: docs/configuration.md, BOT_SECRET_PATTERNS and bounded logs;
 * test/askSafety.test.ts and test/sanitizeLogMessage.test.ts.
 *
 * The model knows where the generated credential is inserted and predicts
 * replacement without using the production pattern list. The driver runs
 * the same data through free text, log, record and event boundaries.
 * Limits: synthetic credentials in supported spellings, no arbitrary
 * unrecognizable credential, telemetry SDK transport, or accessor effects.
 */

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { redactOutboundSecrets } from "../src/security/redactOutboundSecrets.ts";
import { sanitizeLogMessage } from "../src/security/sanitizeLogMessage.ts";
import { sanitizePostHogEvent } from "../src/security/sanitizePostHogEvent.ts";
import {
  sanitizeTelemetryRecord,
  sanitizeTelemetryString,
  sanitizeTelemetryValue,
} from "../src/security/sanitizeTelemetryValue.ts";

const hidden = "[redacted]";
const formats = [
  "ghp",
  "gho",
  "ghu",
  "ghs",
  "ghr",
  "github_pat",
  "installation JWT",
  "private key",
  "OpenAI",
  "Anthropic",
  "Google",
  "Bearer",
  "Basic",
  "Postgres",
  "query token",
  "Slack",
  "AWS",
  "Stripe",
  "JWT",
  "environment credential",
  "benign",
  "long private key",
] as const;
type Format = (typeof formats)[number];

function fixture(format: Format, letters: string) {
  switch (format) {
    case "ghp":
    case "gho":
    case "ghu":
    case "ghs":
    case "ghr":
    case "github_pat":
      return `${format}_${letters.repeat(4)}`;
    case "installation JWT":
      return `ghs_${letters}.${letters}-${letters}`;
    case "private key":
      return `-----BEGIN PRIVATE KEY-----\n${letters}\n-----END PRIVATE KEY-----`;
    case "long private key":
      return `-----BEGIN RSA PRIVATE KEY-----\n${letters.repeat(900)}\n-----END RSA PRIVATE KEY-----`;
    case "OpenAI":
      return `sk-proj-${letters.repeat(3)}`;
    case "Anthropic":
      return `sk-ant-${letters.repeat(3)}`;
    case "Google":
      return `AIza${letters.repeat(6).slice(0, 35)}`;
    case "Bearer":
      return `Authorization: Bearer ${letters}`;
    case "Basic":
      return `Authorization: Basic ${Buffer.from(`fixture:${letters}`).toString("base64")}`;
    case "Postgres":
      return `postgresql://fixture:${letters}@local.invalid/db`;
    case "query token":
      return `token=${letters}`;
    case "Slack":
      return `xoxb-${letters.repeat(3)}`;
    case "AWS":
      return `AKIA${letters.toUpperCase().repeat(4).slice(0, 16)}`;
    case "Stripe":
      return `sk_test_${letters.repeat(3)}`;
    case "JWT":
      return `eyJ${letters.repeat(2)}.${letters.repeat(2)}.${letters}`;
    case "environment credential":
      return `DATABASE_URL=${letters}`;
    case "benign":
      return `ghpending authTokenCount result_${letters} postgres.connect()`;
    default:
      return format satisfies never;
  }
}

const arbitrary = fc.record({
  format: fc.constantFrom(...formats),
  letters: fc.stringMatching(/^[a-zA-Z]{10,18}$/),
  depth: fc.integer({ min: 1, max: 6 }),
});
type TextHistory = ReturnType<typeof arbitrary.generate>["value"];

function wrapValue(value: unknown, depth: number) {
  for (let index = 0; index < depth; index++) value = { items: [index, value] };
  return value;
}

function readSanitizedOutput(read: () => unknown) {
  try {
    return read();
  } catch {
    return { threw: true };
  }
}

const LONG_LOG_PREFIX = "x".repeat(120);

function longLogInput(format: Format, letters: string) {
  // The opener sits inside the bounded scan window and cannot be closed before
  // the cutoff, so only the partial-key rule can redact it. A key body without
  // an end marker is untrusted through the end of the window.
  if (format === "long private key")
    return `${LONG_LOG_PREFIX} -----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(8_000)}`;
  return `${LONG_LOG_PREFIX} ${fixture(format, letters)}\n${"x".repeat(8_000)}`;
}

function longLogExpected(format: Format, letters: string) {
  if (format === "private key" || format === "long private key")
    return `${LONG_LOG_PREFIX} ${hidden}`;
  const retained = format === "benign" ? fixture(format, letters) : hidden;
  return `${LONG_LOG_PREFIX} ${retained}\n${"x".repeat(8_000)}`.slice(0, 2_000);
}

const textLaw = "recognized diagnostics redact once";
oracleProperty({
  id: "outbound-redaction-text",
  owns: [
    "src/security/redactOutboundSecrets.ts#redactOutboundSecrets",
    "src/security/sanitizeLogMessage.ts#sanitizeLogMessage",
    "src/security/sanitizeTelemetryValue.ts#sanitizeTelemetryString",
  ],
  law: {
    statement:
      "For every supported diagnostic fixture the credential is removed, safe text is retained, and a second redaction changes nothing; a log longer than the scan window keeps its retained diagnostics and a credential that opens inside the window is redacted even when the window cuts it off.",
    authority:
      "docs/configuration.md (BOT_SECRET_PATTERNS); test/sanitizeLogMessage.test.ts (private keys, auth headers, bounded messages).",
    limits:
      "Recognized test formats with known token boundaries. A credential that opens inside the bounded scan window is replaced or its line is consumed; a credential that opens after the window is truncated away rather than redacted, and the oracle does not claim to redact beyond the window.",
  },
  histories: {
    arbitrary,
    runs: 36,
    fixedSeeds: [725443],
    bases: 1,
    states: [...formats, "bounded long log", "private key straddling the scan boundary"],
    constructed: [
      ...formats.map((format) => ({
        name: format,
        enters: [format],
        build: (base: TextHistory) => ({ ...base, format }),
      })),
      {
        name: "bounded long log",
        enters: ["bounded long log"],
        build: (base: TextHistory) => base,
      },
      {
        name: "private key straddling the scan boundary",
        enters: ["private key straddling the scan boundary"],
        build: (base: TextHistory) => ({ ...base, format: "long private key" }),
      },
    ],
  },
  model: ({ format, letters }) => {
    const content = format === "benign" ? fixture(format, letters) : hidden;
    const text = `diagnostic ${content}`;
    return {
      text,
      twice: text,
      log: text,
      telemetryRoundTrip: text,
      longLog: longLogExpected(format, letters),
    };
  },
  driver: ({ format, letters }, observe) => {
    const raw = `diagnostic ${fixture(format, letters)}`;
    const longRaw = longLogInput(format, letters);
    observe(
      "surfaces",
      readSanitizedOutput(() => {
        const text = redactOutboundSecrets(raw);
        const telemetry = sanitizeTelemetryString(raw);
        return {
          text,
          twice: redactOutboundSecrets(text),
          log: sanitizeLogMessage(`diagnostic\0 ${fixture(format, letters)}`),
          telemetryRoundTrip: sanitizeTelemetryString(
            JSON.parse(JSON.stringify(telemetry)) as string,
          ),
          longLog: sanitizeLogMessage(longRaw),
        };
      }),
    );
    observe("reach", format);
    if (longRaw.length > 8_000) observe("reach", "bounded long log");
    if (format === "long private key") observe("reach", "private key straddling the scan boundary");
  },
  check: (_plan, trace, expected) =>
    differs("surfaces", textLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "second redaction loses an ordinary diagnostic",
      law: textLaw,
      history: { constructed: "benign" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "surfaces"
            ? { ...entry, value: { ...(entry.value as object), twice: hidden } }
            : entry,
        ),
    },
  ],
});

const treeArbitrary = fc.record({
  format: fc.constantFrom(...formats),
  letters: fc.stringMatching(/^[a-zA-Z]{10,18}$/),
  depth: fc.integer({ min: 1, max: 6 }),
  cycle: fc.boolean(),
  nested: fc.constantFrom("none", "error", "function"),
  alias: fc.constantFrom("api_key", "refresh-token", "DATABASE_URL", "ConnectionString"),
});
type TreeHistory = ReturnType<typeof treeArbitrary.generate>["value"];

const treeLaw = "telemetry redacts nested values without losing safe siblings";
oracleProperty({
  id: "outbound-redaction-tree",
  owns: [
    "src/security/sanitizePostHogEvent.ts#sanitizePostHogEvent",
    "src/security/sanitizeTelemetryValue.ts#sanitizeTelemetryValue",
    "src/security/sanitizeTelemetryValue.ts#sanitizeTelemetryRecord",
  ],
  law: {
    statement:
      "For every generated event, recognized credentials in names and values are removed from records and errors while safe siblings remain and cycles terminate.",
    authority:
      "docs/configuration.md (outbound secret redaction); test/sanitizeLogMessage.test.ts (auth fields); Wave 3 telemetry safety contract.",
    limits:
      "Ordinary own enumerable data and normal Error objects. No authentication against a provider or third-party telemetry delivery.",
  },
  histories: {
    arbitrary: treeArbitrary,
    runs: 30,
    fixedSeeds: [725443],
    bases: 1,
    states: [
      ...formats,
      "cycle",
      "shared object",
      "nested error",
      "credential field name",
      "unsupported properties",
      "error as the only changing child",
      "function as the only changing child",
      "function value",
    ],
    constructed: [
      ...formats.map((format) => ({
        name: format,
        enters: [format],
        build: (base: TreeHistory) => ({ ...base, format }),
      })),
      {
        name: "cycle and shared object are distinct",
        enters: ["cycle", "shared object", "nested error"],
        build: (base) => ({ ...base, cycle: true, depth: 6 }),
      },
      {
        name: "credential names are not serialized",
        enters: ["credential field name"],
        build: (base) => ({ ...base, format: "ghp" }),
      },
      {
        name: "unsupported event properties fall back to an empty record",
        enters: ["unsupported properties"],
        build: (base: TreeHistory) => base,
      },
      {
        name: "an error is the only changing field",
        enters: ["error as the only changing child"],
        build: (base) => ({ ...base, nested: "error", cycle: false }),
      },
      {
        name: "a function is the only changing field",
        enters: ["function as the only changing child"],
        build: (base) => ({ ...base, nested: "function", cycle: false }),
      },
      {
        name: "function values are unsupported",
        enters: ["function value"],
        build: (base: TreeHistory) => base,
      },
    ],
  },
  model: ({ format, letters, depth, cycle, nested, alias }) => {
    const value = format === "benign" ? fixture(format, letters) : hidden;
    const fields = format === "benign" ? { [value]: "ordinary field" } : {};
    const node = { label: "checkout", deep: wrapValue(value, depth), ...fields };
    const cause = { detail: value, [alias]: hidden };
    const error = { name: "Error", message: value, stack: `Error: ${value}`, cause, ...fields };
    const properties = {
      node,
      shared: node,
      error,
      callback: "[unsupported]",
      url: "https://example.invalid/hook",
      pattern: "/fixture/gi",
      metadata: ["2025-01-01T00:00:00.000Z", "[invalid date]", "[unsupported]", "Infinity", "7"],
      ...(nested === "error"
        ? { only: { error } }
        : nested === "function"
          ? { only: { callback: "[unsupported]" } }
          : {}),
      ...(cycle ? { loop: "[circular]" } : {}),
    };
    return {
      value: properties,
      record: properties,
      event: { event: "fixture", properties },
      noEvent: null,
      unsupportedEvent: { properties: {} },
      nullProperties: { event: "fixture", properties: null },
    };
  },
  driver: ({ format, letters, depth, cycle, nested, alias }, observe) => {
    const value = fixture(format, letters);
    const node = { label: "checkout", deep: wrapValue(value, depth), [value]: "ordinary field" };
    const error = new Error(value, { cause: { detail: value, [alias]: "opaque fixture" } });
    error.stack = `Error: ${value}`;
    Object.defineProperty(error, value, { enumerable: true, value: "ordinary field" });
    Object.defineProperty(error, "name", { enumerable: true, value: 42 });
    const properties: Record<string, unknown> = {
      node,
      shared: node,
      error,
      callback: () => 1,
      url: new URL("https://example.invalid/hook"),
      pattern: /fixture/gi,
      metadata: [new Date("2025-01-01T00:00:00.000Z"), new Date(NaN), new Map(), Infinity, 7n],
    };
    if (nested === "error") properties.only = { error };
    if (nested === "function") properties.only = { callback: () => 2 };
    if (cycle) properties.loop = properties;
    const unsupportedProperties = { toJSON: () => ({ sample: true }) };
    observe(
      "surfaces",
      readSanitizedOutput(() => ({
        value: sanitizeTelemetryValue(properties),
        record: sanitizeTelemetryRecord(properties),
        event: sanitizePostHogEvent({ event: "fixture", properties }),
        noEvent: sanitizePostHogEvent(null),
        unsupportedEvent: sanitizePostHogEvent({
          event: "fixture",
          properties: unsupportedProperties,
        }),
        nullProperties: sanitizePostHogEvent({ event: "fixture", properties: null }),
      })),
    );
    observe("reach", format);
    if (properties.loop === properties) observe("reach", "cycle");
    if (properties.node === properties.shared) observe("reach", "shared object");
    if (error.cause) observe("reach", "nested error");
    if (typeof unsupportedProperties.toJSON === "function")
      observe("reach", "unsupported properties");
    if (format !== "benign" && Object.hasOwn(node, value) && Object.hasOwn(error, value))
      observe("reach", "credential field name");
    if (nested === "error") observe("reach", "error as the only changing child");
    if (nested === "function") observe("reach", "function as the only changing child");
    if (typeof properties.callback === "function") observe("reach", "function value");
  },
  check: (_plan, trace, expected) =>
    differs("surfaces", treeLaw, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "telemetry discards safe data instead of sanitizing it",
      law: treeLaw,
      history: { constructed: "cycle and shared object are distinct" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "surfaces" ? { ...entry, value: { properties: {} } } : entry,
        ),
    },
  ],
});
