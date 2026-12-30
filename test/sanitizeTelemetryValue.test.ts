import type { PoolClient } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  redactWorkOutputArtifactPayload,
  saveWorkOutputArtifact,
} from "../src/agentWork/workOutputArtifactRepository.ts";
import { unleasedFence } from "../src/agentWork/writeFence.ts";
import {
  redactOutboundSecrets,
  redactSecrets,
  sanitizeTelemetryRecord,
  sanitizeTelemetryString,
  sanitizeTelemetryValue,
} from "../src/security/redact.ts";
import {
  MIN_REGISTERED_SECRET_LEN,
  createSecretRegistry,
  processSecretRegistry,
  registerConfigSecrets,
} from "../src/security/secretRegistry.ts";
import { makeTestConfig } from "./helpers/config.ts";

const TOKEN = ["ghp", "1234567890123456789012345678901234"].join("_");

describe("sanitizeTelemetryValue", () => {
  it("redacts secret-shaped strings and sensitive keys without mutating inputs", () => {
    const input: Record<string, unknown> = {
      password: "opaque-password",
      api_key: "opaque-api-key",
      privateKey: "opaque-private-key",
      safeId: "work-1",
      nested: [`Bearer ${TOKEN}`],
    };
    const nested = input.nested;

    const sanitized = sanitizeTelemetryValue(input) as Record<string, unknown>;
    const record = sanitizeTelemetryRecord(input);

    const databaseUrl = ["DATABASE_URL=postgres:", "//user:pass@db/app"].join("");
    expect(sanitizeTelemetryString(databaseUrl)).toContain("[redacted]");
    expect(sanitized).toMatchObject({
      password: "[redacted]",
      api_key: "[redacted]",
      privateKey: "[redacted]",
      safeId: "work-1",
      nested: ["[redacted]"],
    });
    expect(record).toEqual(sanitized);
    expect(input.password).toBe("opaque-password");
    expect(input.api_key).toBe("opaque-api-key");
    expect(input.privateKey).toBe("opaque-private-key");
    expect(input.safeId).toBe("work-1");
    expect(input.nested).toBe(nested);
    expect((input.nested as string[])[0]).toBe(`Bearer ${TOKEN}`);
    expect(sanitizeTelemetryRecord(undefined)).toBeUndefined();
  });

  it("handles circular objects, arrays, and depth overflow", () => {
    const circular: Record<string, unknown> = { safeId: "work-1" };
    circular.self = circular;
    const sanitized = sanitizeTelemetryValue({ values: [circular, "safe"] }) as Record<
      string,
      unknown
    >;
    const sanitizedCircular = (sanitized.values as Array<Record<string, unknown>>)[0]!;
    expect(sanitizedCircular.self).toBe("[circular]");
    expect(sanitizedCircular.safeId).toBe("work-1");

    let current: Record<string, unknown> = {};
    const deep = current;
    for (let index = 0; index < 40; index += 1) {
      const next: Record<string, unknown> = {};
      current.child = next;
      current = next;
    }
    expect(JSON.stringify(sanitizeTelemetryValue(deep))).toContain("[unsupported]");
  });

  it("converts special values to safe JSON-compatible values", () => {
    const input = {
      date: new Date("2026-08-25T00:00:00.000Z"),
      invalidDate: new Date(Number.NaN),
      url: new URL(["postgres:", "//user:pass@db/app"].join("")),
      regexp: new RegExp(`Bearer ${TOKEN}`),
      map: new Map([["password", "opaque"]]),
      set: new Set(["opaque"]),
      toJSON: { toJSON: () => ({ password: "opaque" }) },
      functionValue: () => "opaque",
      nan: Number.NaN,
      infinity: Number.POSITIVE_INFINITY,
      bigint: 42n,
      symbol: Symbol(`Bearer ${TOKEN}`),
    };

    const sanitized = sanitizeTelemetryValue(input) as Record<string, unknown>;

    expect(sanitized.date).toBe("2026-08-25T00:00:00.000Z");
    expect(sanitized.invalidDate).toBe("[invalid date]");
    expect(sanitized.url).toContain("[redacted]");
    expect(sanitized.regexp).toContain("[redacted]");
    expect(sanitized.map).toBe("[unsupported]");
    expect(sanitized.set).toBe("[unsupported]");
    expect(sanitized.toJSON).toBe("[unsupported]");
    expect(sanitized.functionValue).toBe("[unsupported]");
    expect(sanitized.nan).toBe("NaN");
    expect(sanitized.infinity).toBe("Infinity");
    expect(sanitized.bigint).toBe("42");
    expect(sanitized.symbol).toContain("[redacted]");
    expect(JSON.stringify(sanitized)).not.toContain(TOKEN);
  });

  it("redacts compound sensitive key aliases", () => {
    const sanitized = sanitizeTelemetryRecord({
      userPassword: "opaque",
      auth_token: "opaque",
      openai_api_key: "opaque",
      "x-api-key": "opaque",
      workItemId: "work-1",
    });
    expect(sanitized).toEqual({
      userPassword: "[redacted]",
      auth_token: "[redacted]",
      openai_api_key: "[redacted]",
      "x-api-key": "[redacted]",
      workItemId: "work-1",
    });
  });

  it("redacts partial private keys and propagates default PII redaction", async () => {
    const { setDefaultPiiRedaction } = await import("../src/security/redact.ts");
    const partialPem = "prefix -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA";
    expect(sanitizeTelemetryString(partialPem)).toBe("prefix [redacted]");
    setDefaultPiiRedaction(true);
    try {
      const sanitized = sanitizeTelemetryRecord({
        note: "alice@example.com from 192.168.1.42 call +1-555-123-4567",
      });
      const text = String(sanitized?.note);
      expect(text).not.toContain("alice@example.com");
      expect(text).not.toContain("192.168.1.42");
      expect(text).not.toContain("555-123-4567");
    } finally {
      setDefaultPiiRedaction(false);
    }
  });

  it("redacts Slack client tokens and legacy trace credential formats", async () => {
    const { createSecretRedactor } = await import("../src/security/redact.ts");
    const { makeTestConfig } = await import("./helpers/config.ts");
    const redactor = createSecretRedactor(makeTestConfig());
    const samples = [
      ["xoxc", "1234567890", "abcdef"].join("-"),
      ["xoxe.xoxp", "1", "abcdef"].join("-"),
      ["xoxd", "1234567890", "abcdef"].join("-"),
      ["npm", "a".repeat(36)].join("_"),
      ["ghs", "abc.def123"].join("_"),
      ["sk", "live", "1234567890abcdef"].join("_"),
    ];
    for (const sample of samples) {
      expect(redactor.redact(`seen ${sample} here`)).toBe("seen [redacted] here");
      expect(sanitizeTelemetryString(`seen ${sample} here`)).toBe("seen [redacted] here");
    }
  });

  it("preserves structured tool keys when redactKeys is false while still redacting secrets", () => {
    const token = ["sk", "live", "1234567890abcdef"].join("_");
    const sanitized = sanitizeTelemetryValue(
      {
        query: "find auth middleware",
        body: `note Bearer ${token}`,
        properties: { query: { type: "string" }, body: { type: "string" } },
      },
      { redactKeys: false },
    ) as Record<string, unknown>;
    expect(sanitized.query).toBe("find auth middleware");
    expect(sanitized.body).toBe("note [redacted]");
    expect(sanitized.properties).toEqual({
      query: { type: "string" },
      body: { type: "string" },
    });
  });
});

describe("ProcessSecretRegistry and unified redaction", () => {
  afterEach(() => {
    processSecretRegistry.clear();
  });

  it("ignores secrets shorter than MIN_REGISTERED_SECRET_LEN", () => {
    const registry = createSecretRegistry();
    registry.register("short7!");
    expect(registry.size).toBe(0);
    expect(registry.redact("value short7! here")).toBe("value short7! here");
    expect(MIN_REGISTERED_SECRET_LEN).toBe(8);
  });

  it("redacts raw, JSON-escaped, URL-encoded, base64, base64url, and trimmed PEM-line variants", () => {
    const registry = createSecretRegistry();
    const secret = 'my/secret+val="line1"\nline2+extra';
    const pem = [
      ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
      "MIIEowIBAAKCAQEA0123456789abcdef0123456789abcdef",
      "ZZZ9876543210fedcba9876543210fedcba9876543210",
      ["-----END", "RSA PRIVATE KEY-----"].join(" "),
    ].join("\n");
    registry.registerMany([secret, pem]);

    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const urlEncoded = encodeURIComponent(secret);
    const b64 = Buffer.from(secret, "utf8").toString("base64");
    const b64Url = Buffer.from(secret, "utf8").toString("base64url");

    for (const encoded of [
      secret,
      jsonEscaped,
      urlEncoded,
      b64,
      b64Url,
      "MIIEowIBAAKCAQEA0123456789abcdef0123456789abcdef",
      "ZZZ9876543210fedcba9876543210fedcba9876543210",
    ]) {
      const result = registry.redact(`before ${encoded} after`);
      expect(result).toBe("before [redacted] after");
    }
  });

  it("integrates processSecretRegistry with unified redactSecrets and redactOutboundSecrets", () => {
    const runtimeSecret = "opaque-runtime-secret-value-9911";
    processSecretRegistry.register(runtimeSecret);
    const b64 = Buffer.from(runtimeSecret, "utf8").toString("base64");

    expect(redactSecrets(`raw ${runtimeSecret} b64 ${b64}`)).toBe("raw [redacted] b64 [redacted]");
    expect(redactOutboundSecrets(`raw ${runtimeSecret} b64 ${b64}`)).toBe(
      "raw [redacted] b64 [redacted]",
    );
  });

  it("registers config secrets across both web and worker configs", () => {
    const webCfg = makeTestConfig({
      runtime: { role: "web", databaseUrl: "postgres://u:web-db-secret-88@db/app" },
      webhook: { secret: "web-hook-secret-77" },
      posthog: { projectToken: "phc_webprojecttoken1234" },
    });
    const registry = createSecretRegistry();
    registerConfigSecrets(webCfg, registry);

    expect(registry.redact("leak web-hook-secret-77 end")).toBe("leak [redacted] end");
    expect(registry.redact("leak phc_webprojecttoken1234 end")).toBe("leak [redacted] end");
    expect(registry.redact(`b64 ${Buffer.from("web-hook-secret-77").toString("base64")}`)).toBe(
      "b64 [redacted]",
    );
  });

  it("redacts JSON credential assignments, unquoted credentials, and PostHog tokens", () => {
    const jsonPayload = JSON.stringify({
      password: "superSecretPassword42",
      api_key: "liveKeyValue987654",
      safe: "hello",
    });
    const redactedJson = redactOutboundSecrets(jsonPayload);
    expect(redactedJson).not.toContain("superSecretPassword42");
    expect(redactedJson).not.toContain("liveKeyValue987654");
    expect(JSON.parse(redactedJson)).toEqual({
      password: "[redacted]",
      api_key: "[redacted]",
      safe: "hello",
    });

    const envLine = "export CLIENT_PASSWD=mySecretPass99";
    expect(redactSecrets(envLine)).toBe("export CLIENT_PASSWD=[redacted]");
    expect(redactSecrets("export DB_PASSWORD=mySecretPass99")).not.toContain("mySecretPass99");

    const posthogPersonal = "token phx_1234567890abcdef and phc_abcdef1234567890";
    expect(redactOutboundSecrets(posthogPersonal)).toBe("token [redacted] and [redacted]");
    expect(redactSecrets(posthogPersonal)).toBe("token [redacted] and [redacted]");
  });

  it("applies key-aware redaction and ignores preEncodedEnvelope bypass when saving artifacts", async () => {
    const sanitized = redactWorkOutputArtifactPayload({
      answer: 'see {"password":"myRealPassword99"}',
      authorization: "opaque-auth-header",
      nested: { clientSecret: "opaque-client-secret", keep: "ok" },
    });
    expect(sanitized.authorization).toBe("[redacted]");
    expect((sanitized.nested as Record<string, unknown>).clientSecret).toBe("[redacted]");
    expect((sanitized.nested as Record<string, unknown>).keep).toBe("ok");
    expect(sanitized.answer).not.toContain("myRealPassword99");

    let savedEnvelope = "";
    const fakeClient = {
      async query(_sql: string, values?: unknown[]) {
        savedEnvelope = typeof values?.[5] === "string" ? values[5] : "";
        return {
          rows: [
            {
              work_item_id: "wi-1",
              artifact_kind: "ask_reply",
              head_sha: "a".repeat(40),
              input_fingerprint: "fp-1",
              payload_hash: "hash-1",
              envelope: savedEnvelope,
              encoded_bytes: Buffer.byteLength(savedEnvelope, "utf8"),
              lease_epoch: null,
              attempt_count: 0,
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as PoolClient;

    const rawSecret = "ghp_1234567890123456789012345678901234";
    const row = await saveWorkOutputArtifact(fakeClient, {
      workItemId: "wi-1",
      artifactKind: "ask_reply",
      headSha: "a".repeat(40),
      inputFingerprint: "fp-1",
      payload: {
        answer: `token ${rawSecret}`,
        password: "opaque-db-password",
      },
      preEncodedEnvelope: JSON.stringify({
        answer: `token ${rawSecret}`,
        password: "opaque-db-password",
      }),
      fence: unleasedFence(),
      attemptCount: 0,
    });

    expect(row).not.toBeNull();
    expect(savedEnvelope).not.toContain(rawSecret);
    expect(savedEnvelope).not.toContain("opaque-db-password");
    expect(JSON.parse(savedEnvelope)).toEqual({
      answer: "token [redacted]",
      password: "[redacted]",
    });
  });

  it("redacts query and body keys in telemetry records without TRACE_PRESERVED_KEYS bypass", () => {
    const sanitized = sanitizeTelemetryRecord({
      query: "SELECT * FROM secrets",
      body: "raw request payload",
      safe: "kept",
    });
    expect(sanitized).toEqual({
      query: "[redacted]",
      body: "[redacted]",
      safe: "kept",
    });
  });
});
