import { describe, expect, it } from "vitest";
import { MAX_LOG_MESSAGE_LEN, MAX_LOG_REDACTION_SCAN_LEN } from "../src/settings/index.ts";
import { sanitizeLogMessage } from "../src/security/redact.ts";

const jwtLikeSecret = `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(5)}`;

describe("sanitizeLogMessage", () => {
  it("strips null bytes", () => {
    expect(sanitizeLogMessage("fail\0here")).toBe("failhere");
  });

  it("redacts bearer tokens", () => {
    expect(sanitizeLogMessage("auth failed Bearer ghp_abc123")).toBe("auth failed [redacted]");
  });

  it("redacts labeled secrets", () => {
    expect(sanitizeLogMessage("token=supersecret password: x api_key=123")).toBe(
      "[redacted] [redacted] [redacted]",
    );
  });

  it("redacts installation tokens in stderr", () => {
    const out = sanitizeLogMessage("clone failed for ghs_0123456789012345678901234567890123");
    expect(out).not.toContain("ghs_0123456789012345678901234567890123");
    expect(out).toContain("[redacted]");
  });

  it("redacts a stateless installation token", () => {
    const payload = "eyJpc3MiOiJnaXRodWIuY29tIiwiaWF0IjoxNzAwMDAwMDAwfQ";
    const signature = "abcdefghijklmnopqrstuvwxyz0123456789-";
    const token = `ghs_123456_eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${payload}.${signature}`;
    const out = sanitizeLogMessage(`clone failed for ${token}`);
    expect(out).toBe("clone failed for [redacted]");
  });

  it("leaves a bare ghs mention unchanged", () => {
    expect(sanitizeLogMessage("ghs mention in a sentence")).toBe("ghs mention in a sentence");
  });

  it("preserves a ghs_ prefixed identifier", () => {
    const text = "see ghs_installation_token_cache in the loader";
    expect(sanitizeLogMessage(text)).toBe(text);
  });

  it.each([
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    jwtLikeSecret,
    "sk_live_1234567890abcdef",
  ])("redacts boundary secret %s", (secret) => {
    const out = sanitizeLogMessage(`leak ${secret} end`);
    expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
  });

  it.each(["skylight", "eyJsomething", "secret key rotation"])(
    "preserves non-secret text %s",
    (text) => {
      expect(sanitizeLogMessage(text)).toBe(text);
    },
  );

  it("redacts context-qualified verification and OTP codes without redacting PR numbers", async () => {
    const { redactOutboundSecrets } = await import("../src/security/redact.ts");
    const out = redactOutboundSecrets(
      "Use verification code: 482910 for PR #482910 and PR 123456; OTP=987654",
    );
    expect(out).not.toContain("482910 for");
    expect(out).not.toContain("987654");
    expect(out).toContain("PR #482910");
    expect(out).toContain("PR 123456");
  });

  it("redacts Authorization headers", () => {
    expect(sanitizeLogMessage("Authorization: Bearer xyz")).toBe("[redacted]");
    expect(sanitizeLogMessage("Authorization: Token abc123")).toBe("[redacted]");
    expect(sanitizeLogMessage("Authorization: Basic dXNlcjpwYXNz")).toBe("[redacted]");
  });

  it("truncates to 2000 characters", () => {
    const long = "x".repeat(2500);
    expect(sanitizeLogMessage(long)).toHaveLength(MAX_LOG_MESSAGE_LEN);
  });

  it("redacts tokens before final truncation", () => {
    const secret = "ghs_0123456789012345678901234567890123";
    const out = sanitizeLogMessage(
      `clone failed ${secret} ${"x".repeat(MAX_LOG_REDACTION_SCAN_LEN)}`,
    );
    expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
    expect(out).toHaveLength(MAX_LOG_MESSAGE_LEN);
  });

  it("redacts a secret straddling the old scan cap after earlier redaction shrinks the prefix", () => {
    const secret = "ghs_0123456789012345678901234567890123";
    const lead = "a".repeat(98);
    const keyOverhead = "-----BEGIN RSA PRIVATE KEY-----\n\n-----END RSA PRIVATE KEY-----\n".length;
    const tokenStart = MAX_LOG_REDACTION_SCAN_LEN - 8;
    const keyBody = "x".repeat(tokenStart - lead.length - keyOverhead);
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${keyBody}\n-----END RSA PRIVATE KEY-----\n`;
    expect(lead.length + key.length).toBeLessThan(MAX_LOG_REDACTION_SCAN_LEN);
    expect(lead.length + key.length + secret.length).toBeGreaterThan(MAX_LOG_REDACTION_SCAN_LEN);

    const out = sanitizeLogMessage(`${lead}${key}${secret} and tail`);

    expect(out).not.toContain(secret);
    expect(out).not.toContain("ghs_");
    expect(out).toBe(`${lead}[redacted]\n[redacted] and tail`);
  });

  it("bounds multi-megabyte input and completes quickly", () => {
    const secret = "ghp_0123456789012345678901234567890123";
    const raw = `${secret} ${"x".repeat(4 * 1024 * 1024)}`;
    const started = performance.now();
    const out = sanitizeLogMessage(raw);
    const elapsed = performance.now() - started;

    expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
    expect(out).toHaveLength(MAX_LOG_MESSAGE_LEN);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("redacts private key starts that run past the scan cap", () => {
    const out = sanitizeLogMessage(
      `failed -----BEGIN RSA PRIVATE KEY-----\n${"x".repeat(MAX_LOG_REDACTION_SCAN_LEN * 2)}`,
    );
    expect(out).toBe("failed [redacted]");
  });

  it("redacts an installation token straddling the scan cap after a NUL prefix", () => {
    const token = "ghs_0123456789012345678901234567890123";
    const out = sanitizeLogMessage(`${"\0".repeat(MAX_LOG_REDACTION_SCAN_LEN * 2 - 8)}${token}`);
    expect(out).toBe("[redacted]");
    expect(out).not.toContain("ghs_");
  });

  it("redacts a credential URL straddling the scan cap after a NUL prefix", () => {
    const url = "mysql://alice:Secret1234567@db/app";
    const out = sanitizeLogMessage(`${"\0".repeat(MAX_LOG_REDACTION_SCAN_LEN * 2 - 27)}${url}`);
    expect(out).toBe("[redacted]");
    expect(out).not.toContain("Secret1234567");
  });

  it("discards an incomplete trailing token when NUL padding exhausts lookahead", () => {
    const out = sanitizeLogMessage(
      `${"\0".repeat(MAX_LOG_REDACTION_SCAN_LEN * 2 - 30)}err mysql://alice:Secret1234567${"\0".repeat(MAX_LOG_MESSAGE_LEN + 64)}@db/app`,
    );
    expect(out).toBe("err ");
    expect(out).not.toContain("Secret1234567");
  });

  it("masks an unterminated long credential URL cut past the lookahead limit", () => {
    const password = "S".repeat(MAX_LOG_MESSAGE_LEN + 500);
    const out = sanitizeLogMessage(
      `${"\0".repeat(MAX_LOG_REDACTION_SCAN_LEN * 2 - 20)}https://alice:${password}@db.example.com/app`,
    );
    expect(out).toBe("[redacted]");
    expect(out).not.toContain("SSSS");
  });

  it("preserves long non-secret URLs with ports when truncated past lookahead", () => {
    const pathTail = "x".repeat(MAX_LOG_REDACTION_SCAN_LEN * 2 + MAX_LOG_MESSAGE_LEN + 100);
    const out = sanitizeLogMessage(`https://example.com:8080/${pathTail}`);
    expect(out.startsWith("https://example.com:8080/")).toBe(true);
    expect(out).toHaveLength(MAX_LOG_MESSAGE_LEN);
  });
});
