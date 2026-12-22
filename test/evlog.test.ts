import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../src/errors/appError.ts";
import * as evlog from "../src/evlog.ts";
import { sanitizePostHogEvent, sanitizeTelemetryRecord } from "../src/security/redact.ts";
import {
  LOG_SHIPPING_MAX_QUEUED_BYTES,
  LOG_SHIPPING_MAX_QUEUED_LINES,
  LOG_SHIPPING_MAX_REQUEST_BYTES,
  LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS,
} from "../src/settings/index.ts";
import { APP_VERSION, readAppVersion } from "../src/version.ts";
import { makeTestConfig } from "./helpers/config.ts";

const TOKEN = ["ghp", "1234567890123456789012345678901234"].join("_");

describe("evlog wide events", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    evlog.initEvlog("error", { silent: true, suppressDrainWarning: true });
  });

  it("recordEvent appends linearly without array-merge duplication", () => {
    evlog.initEvlog("debug", {
      silent: true,
      suppressDrainWarning: true,
      maxWideEvents: 128,
    });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    for (let i = 0; i < 50; i++) {
      evlog.recordEvent(logger, `evt_${i}`, { i }, "info");
    }
    const events = logger.getContext().events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(50);
    expect(events[49]?.event).toBe("evt_49");
  });

  it("drops debug sub-events when LOG_LEVEL is info", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    evlog.recordEvent(logger, "debug_evt", {}, "debug");
    evlog.recordEvent(logger, "info_evt", {}, "info");
    vi.spyOn(logger, "emit").mockResolvedValue(null);
    await evlog.emitOperationLogger(logger);
    const names = (logger.getContext().events as Array<Record<string, unknown>>).map(
      (e) => e.event,
    );
    expect(names).toEqual(["info_evt"]);
  });

  it("caps sub-events at LOG_MAX_WIDE_EVENTS", () => {
    evlog.initEvlog("debug", {
      silent: true,
      suppressDrainWarning: true,
      maxWideEvents: 5,
    });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    for (let i = 0; i < 7; i++) {
      evlog.recordEvent(logger, `evt_${i}`, {}, "info");
    }
    const ctx = logger.getContext();
    expect((ctx.events as unknown[]).length).toBe(5);
    expect(ctx.eventsDropped).toBe(2);
  });

  it("resets maxWideEvents when re-initialized without option", () => {
    evlog.initEvlog("debug", {
      silent: true,
      suppressDrainWarning: true,
      maxWideEvents: 5,
    });
    evlog.initEvlog("debug", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    for (let i = 0; i < 10; i++) {
      evlog.recordEvent(logger, `evt_${i}`, {}, "info");
    }
    expect((logger.getContext().events as unknown[]).length).toBe(10);
  });

  it("recordEvent accepts undefined fields without throwing", () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    expect(() => evlog.recordEvent(logger, "no_fields")).not.toThrow();
    expect(() => evlog.recordEvent(logger, "explicit_undefined", undefined)).not.toThrow();
    const events = logger.getContext().events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(2);
    expect(events[0]?.event).toBe("no_fields");
    expect(events[1]?.event).toBe("explicit_undefined");
  });

  it("recursively redacts fields before storing structured log events", () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    const fields: Record<string, unknown> = {
      errorMessage: `failed Bearer ${TOKEN}`,
      errorContext: {
        workItemId: "work-1",
        rawValue: ["DATABASE_URL=postgres://user:pass@db/app"],
      },
    };
    fields.circular = fields;

    evlog.recordEvent(logger, "error", fields, "error");

    const stored = (logger.getContext().events as Array<Record<string, unknown>>)[0];
    expect(stored?.errorMessage).toContain("[redacted]");
    expect((stored?.errorContext as Record<string, unknown> | undefined)?.workItemId).toBe(
      "work-1",
    );
    expect(stored?.circular).toBe("[circular]");
    expect(JSON.stringify(stored)).not.toContain("postgres://");
  });

  it("sanitizes operation context before storing and emitting", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
      context: { errorMessage: `Bearer ${TOKEN}`, safeId: "work-1" },
    });
    expect(logger.getContext().errorMessage).toBe("[redacted]");
    expect(logger.getContext().safeId).toBe("work-1");

    logger.set({ password: "opaque-password" });
    const emit = vi.spyOn(logger, "emit").mockResolvedValue(null);
    await evlog.emitOperationLogger(logger);

    expect(logger.getContext().password).toBe("[redacted]");
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("sanitizes errors passed to the operation logger", async () => {
    evlog.initEvlog("error", {
      silent: false,
      pretty: false,
      redact: false,
      suppressDrainWarning: true,
    });
    const output = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const thrown = new AppError({
      domain: "review",
      kind: "specialist_failed",
      message: "worker failed",
      cause: { apiKey: "opaque-provider-key" },
    });

    await expect(
      evlog.runWithOperationLogger({ method: "JOB", path: "/test" }, async () => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);

    const emitted = JSON.stringify(output.mock.calls);
    expect(output).toHaveBeenCalled();
    expect(emitted).not.toContain("opaque-provider-key");
    expect(emitted).toContain("[redacted]");
  });

  it("sanitizes the global logger fallback", () => {
    evlog.initEvlog("error", { silent: false, pretty: false, suppressDrainWarning: true });
    const output = vi.spyOn(console, "error").mockImplementation(() => undefined);

    evlog.logError("worker_failed", {
      password: "opaque-password",
      safeId: "work-1",
    });

    expect(output).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(output.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      level: "error",
      event: "worker_failed",
      password: "[redacted]",
      safeId: "work-1",
    });
  });

  it("recordEvent skips debug-level entries when LOG_LEVEL is info", () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: "/test",
    });
    evlog.recordEvent(logger, "skipped", {}, "debug");
    expect((logger.getContext().events as unknown[] | undefined)?.length ?? 0).toBe(0);
    evlog.recordEvent(logger, "kept", {}, "info");
    expect(
      (logger.getContext().events as Array<Record<string, unknown>>).map((e) => e.event),
    ).toEqual(["kept"]);
  });
  it.each([
    { redact: true, expected: "a***@***.com" },
    { redact: false, expected: "alice@example.com" },
  ])("applies redact=$redact to emitted PII", ({ redact, expected }) => {
    evlog.initEvlog("info", {
      silent: true,
      pretty: false,
      redact,
      suppressDrainWarning: true,
    });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    logger.set({ contact: "alice@example.com" });

    const wide = logger.emit();

    expect(wide).toMatchObject({ contact: expected });
  });

  it("returns a shallow copy from getContext", () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    const nested = { count: 1 };
    logger.set({ nested });

    const snapshot = logger.getContext();
    snapshot.method = "MUTATED";

    expect(snapshot).not.toBe(logger.getContext());
    expect(snapshot.nested).toBe(nested);
    expect(logger.getContext().method).toBe("JOB");
  });

  it("sanitizes the whole initial context including requestId before emitting", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({
      method: "JOB",
      path: `/test/${TOKEN}`,
      requestId: `request Bearer ${TOKEN}`,
    });
    vi.spyOn(logger, "emit").mockResolvedValue(null);

    await evlog.emitOperationLogger(logger);

    const serialized = JSON.stringify(logger.getContext());
    expect(serialized).not.toContain(TOKEN);
    expect(logger.getContext().requestId).toContain("[redacted]");
    expect(logger.getContext().path).toContain("[redacted]");
  });

  it("attaches an empty events array when no sub-events were recorded", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    vi.spyOn(logger, "emit").mockResolvedValue(null);

    await evlog.emitOperationLogger(logger);

    expect(logger.getContext().events).toEqual([]);
  });

  it("concatenates recorded sub-events with an existing events array", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    logger.set({ events: [{ event: "existing", level: "info" }] });
    evlog.recordEvent(logger, "added", { value: 1 }, "info");
    vi.spyOn(logger, "emit").mockResolvedValue(null);

    await evlog.emitOperationLogger(logger);

    const events = logger.getContext().events as Array<Record<string, unknown>>;
    expect(events.map((entry) => entry.event)).toEqual(["existing", "added"]);
  });

  it("keeps an error sub-event at info stream level", async () => {
    evlog.initEvlog("info", { silent: false, pretty: false, suppressDrainWarning: true });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    evlog.recordEvent(logger, "nested_failure", {}, "error");

    await evlog.emitOperationLogger(logger);

    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    const wide = JSON.parse(String(info.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(wide.level).toBe("info");
    expect(wide.events).toEqual([
      expect.objectContaining({ event: "nested_failure", level: "error" }),
    ]);
  });

  it("emits a direct logger error at error stream level", async () => {
    evlog.initEvlog("info", { silent: false, pretty: false, suppressDrainWarning: true });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    logger.error(new Error("boom"));

    await evlog.emitOperationLogger(logger);

    expect(info).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    const wide = JSON.parse(String(error.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(wide).toMatchObject({
      level: "error",
      error: expect.objectContaining({ message: "boom" }),
    });
  });

  it("emits formatted duration and numeric durationMs", () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });

    const wide = logger.emit();

    expect(wide).toMatchObject({ duration: expect.any(String), durationMs: expect.any(Number) });
  });

  it("sanitizes manually added events and array fields in place without duplicating entries", async () => {
    evlog.initEvlog("info", { silent: true, redact: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    logger.set({
      events: [{ event: "manual", level: "info", password: "opaque-password" }],
      tags: [`Bearer ${TOKEN}`, "safe"],
    });
    vi.spyOn(logger, "emit").mockResolvedValue(null);

    await evlog.emitOperationLogger(logger);

    const ctx = logger.getContext();
    expect(ctx.events).toEqual([{ event: "manual", level: "info", password: "[redacted]" }]);
    expect(ctx.tags).toEqual(["[redacted]", "safe"]);
  });

  it("masks IPv4, credit card, phone, and IBAN PII when redact is enabled", () => {
    evlog.initEvlog("info", { silent: true, redact: true, suppressDrainWarning: true });
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    logger.set({
      email: "alice@example.com",
      ip: "192.168.1.42",
      card: "4111 2222 3333 4444",
      phone: "+33 6 12 34 56 78",
      iban: "FR76 3000 6000 0112 3456 7890 189",
    });

    const wide = logger.emit();

    expect(wide).toMatchObject({
      email: "a***@***.com",
      ip: "***.***.***.42",
      card: "****4444",
      phone: "+33******78",
      iban: "FR76****189",
    });
  });

  it("emits one high-water warning, preserves warn/error over info, and keeps lastEvent intact", () => {
    evlog.initEvlog("info", {
      silent: false,
      pretty: false,
      maxWideEvents: 10,
      suppressDrainWarning: true,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logger = evlog.createOperationLogger({ method: "JOB", path: "/test" });
    for (let i = 0; i < 9; i += 1) {
      evlog.recordEvent(logger, `info_${i}`, {}, "info");
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("wide_events_high_water");

    evlog.recordEvent(logger, "info_9", {}, "info");
    evlog.recordEvent(logger, "info_dropped", {}, "info");
    expect(logger.getContext().lastEvent).toBe("info_9");
    expect(logger.getContext().eventsTruncated).toBe(true);

    evlog.recordEvent(logger, "terminal_failure", { code: "boom" }, "error");
    const events = logger.getContext().events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(10);
    expect(events.some((entry) => entry.event === "terminal_failure")).toBe(true);
    expect(logger.getContext().lastEvent).toBe("terminal_failure");
  });
});

describe("runWithOperationLogger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    evlog.initEvlog("error", { silent: true, suppressDrainWarning: true });
  });

  it("propagates fn error when emit throws", async () => {
    const realCreate = evlog.createOperationLogger;
    vi.spyOn(evlog, "createOperationLogger").mockImplementation((meta) => {
      const logger = realCreate(meta);
      vi.spyOn(logger, "emit").mockRejectedValue(new Error("emit failed"));
      return logger;
    });

    await expect(
      evlog.runWithOperationLogger({ method: "GET", path: "/test" }, async () => {
        throw new Error("original");
      }),
    ).rejects.toThrow("original");
  });

  it("logs emit failures safely without throwing out of finally", async () => {
    evlog.initEvlog("error", { silent: false, pretty: false, suppressDrainWarning: true });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      evlog.runWithOperationLogger({ method: "GET", path: "/ok" }, async () => {
        const logger = evlog.tryUseLogger();
        if (!logger) throw new Error("missing operation logger");
        vi.spyOn(logger, "emit").mockRejectedValue(new Error("sink unavailable"));
        return "done";
      }),
    ).resolves.toBe("done");
    expect(error).toHaveBeenCalledTimes(1);
    const output = String(error.mock.calls[0]?.[0]);
    expect(output).toContain("evlog_emit_failed");
    expect(output).toContain("sink unavailable");
  });
});

describe("application version metadata", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    evlog.initEvlog("error", { silent: true, suppressDrainWarning: true });
  });

  it("reads APP_VERSION from the root package manifest and rejects missing or invalid manifests", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
      version: string;
    };
    expect(APP_VERSION).toBe(pkg.version);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-version-"));
    try {
      const missingUrl = pathToFileURL(path.join(tmpDir, "missing.json"));
      expect(() => readAppVersion(missingUrl)).toThrow();

      const invalidPath = path.join(tmpDir, "invalid.json");
      fs.writeFileSync(invalidPath, JSON.stringify({ version: "not-a-semver" }), "utf8");
      expect(() => readAppVersion(pathToFileURL(invalidPath))).toThrow();

      const validPath = path.join(tmpDir, "valid.json");
      fs.writeFileSync(validPath, JSON.stringify({ version: "1.2.3" }), "utf8");
      expect(readAppVersion(pathToFileURL(validPath))).toBe("1.2.3");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("includes application version on global structured logs and preserves explicit event version fields", () => {
    evlog.initEvlog("info", { silent: false, pretty: false, suppressDrainWarning: true });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    evlog.logInfo("boot", { appVersion: APP_VERSION, role: "worker" });
    evlog.logInfo("schema_migration_applied", { version: "048_work_output_artifacts.sql" });

    expect(info).toHaveBeenCalledTimes(2);
    const bootLine = JSON.parse(String(info.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(bootLine).toMatchObject({
      service: "pr-agent",
      version: APP_VERSION,
      event: "boot",
      appVersion: APP_VERSION,
      role: "worker",
    });

    const migrationLine = JSON.parse(String(info.mock.calls[1]?.[0])) as Record<string, unknown>;
    expect(migrationLine).toMatchObject({
      service: "pr-agent",
      event: "schema_migration_applied",
      version: "048_work_output_artifacts.sql",
    });
  });

  it("includes application version on wide operation events and retains it after reinitialization", () => {
    evlog.initEvlog("info", { silent: true, pretty: false, suppressDrainWarning: true });
    const firstWide = evlog.createOperationLogger({ method: "JOB", path: "/first" }).emit();
    expect(firstWide).toMatchObject({ service: "pr-agent", version: APP_VERSION });

    evlog.initEvlog("debug", { silent: true, pretty: false, suppressDrainWarning: true });
    const secondWide = evlog.createOperationLogger({ method: "JOB", path: "/second" }).emit();
    expect(secondWide).toMatchObject({ service: "pr-agent", version: APP_VERSION });
  });

  it("keeps boot appVersion visible in pretty output", () => {
    evlog.initEvlog("info", { silent: false, pretty: true, suppressDrainWarning: true });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    evlog.logInfo("boot", { appVersion: APP_VERSION, role: "web" });

    const rendered = [...log.mock.calls, ...info.mock.calls]
      .flat()
      .map((item) => String(item))
      .join("\n");
    expect(rendered).toContain("appVersion");
    expect(rendered).toContain(APP_VERSION);
  });

  it("propagates initEvlog redact setting to default telemetry and PostHog PII redaction", () => {
    evlog.initEvlog("info", { redact: true, silent: true, suppressDrainWarning: true });
    const redactedRecord = sanitizeTelemetryRecord({ note: "alice@example.com" });
    expect(String(redactedRecord?.note)).not.toContain("alice@example.com");
    const redactedEvent = sanitizePostHogEvent({
      distinctId: "installation:1",
      event: "e",
      properties: { detail: "ip 10.20.30.40" },
    });
    expect(String((redactedEvent?.properties as Record<string, unknown>)?.detail)).not.toContain(
      "10.20.30.40",
    );

    evlog.initEvlog("info", { redact: false, silent: true, suppressDrainWarning: true });
    const rawRecord = sanitizeTelemetryRecord({ note: "alice@example.com" });
    expect(rawRecord?.note).toBe("alice@example.com");
    const rawEvent = sanitizePostHogEvent({
      distinctId: "installation:1",
      event: "e",
      properties: { detail: "ip 10.20.30.40" },
    });
    expect((rawEvent?.properties as Record<string, unknown>)?.detail).toBe("ip 10.20.30.40");
  });
});

describe("PostHog log shipping", () => {
  type LogRecord = {
    readonly severityText: string;
    readonly body: { readonly stringValue: string };
  };
  type LogsRequest = {
    readonly resourceLogs: ReadonlyArray<{
      readonly scopeLogs: ReadonlyArray<{ readonly logRecords: readonly LogRecord[] }>;
    }>;
  };
  const shipTo = {
    projectToken: "phc_test",
    host: "https://posthog.example/",
    processRole: "worker",
  } as const;

  const start = (options?: { readonly projectToken?: string }) => {
    evlog.initEvlog("info", {
      silent: false,
      pretty: false,
      redact: true,
      shipTo: { ...shipTo, ...options },
    });
  };
  const stubFetch = (respond: (request: { readonly attempt: number }) => Promise<Response>) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      respond({ attempt: fetchMock.mock.calls.length }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const deferred = <T>() => {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  };
  const bodyOf = (init: RequestInit) => (typeof init.body === "string" ? init.body : "");
  const recordsIn = (init: RequestInit) =>
    (JSON.parse(bodyOf(init)) as LogsRequest).resourceLogs
      .flatMap((resource) => resource.scopeLogs)
      .flatMap((scope) => scope.logRecords)
      .map((record) => ({
        severity: record.severityText,
        line: JSON.parse(record.body.stringValue) as Record<string, unknown>,
      }));
  const localLines = (spy: { readonly mock: { readonly calls: unknown[][] } }) =>
    spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);

  let info: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    evlog.initEvlog("error", { silent: true, suppressDrainWarning: true });
  });

  it("ships redacted global lines and operation events, and nothing without a token", async () => {
    const fetchMock = stubFetch(async () => new Response("{}"));
    start();

    evlog.logWarn("queue_failed", { password: "opaque-password", contact: "dev@example.com" });
    await expect(
      evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
        evlog.logInfo("review_started", { workItemId: "work-1" });
        throw new Error(`push failed with Bearer ${TOKEN}`);
      }),
    ).rejects.toThrow("push failed");
    await evlog.flushShippedLogs();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://posthog.example/i/v1/logs");
    expect(init.headers).toMatchObject({ Authorization: "Bearer phc_test" });
    expect(bodyOf(init)).not.toMatch(/opaque-password|dev@example\.com|ghp_/);
    expect(recordsIn(init)).toMatchObject([
      {
        severity: "WARN",
        line: { event: "queue_failed", processRole: "worker", service: "pr-agent" },
      },
      {
        severity: "ERROR",
        line: {
          method: "JOB",
          path: "/review",
          processRole: "worker",
          events: [{ event: "review_started", workItemId: "work-1" }],
        },
      },
    ]);

    fetchMock.mockClear();
    start({ projectToken: "  " });
    evlog.logWarn("queue_failed");
    await evlog.flushShippedLogs();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("splits batches by size and reports a line too large to send", async () => {
    const fetchMock = stubFetch(async () => new Response("{}"));
    start();
    const quoted = '"'.repeat(LOG_SHIPPING_MAX_REQUEST_BYTES / 20);

    for (const id of [1, 2, 3, 4]) evlog.logInfo("large", { id, quoted });
    evlog.logInfo("oversized", { text: "x".repeat(LOG_SHIPPING_MAX_REQUEST_BYTES) });
    evlog.logInfo("after", { id: 5 });
    await evlog.flushShippedLogs();
    await evlog.flushShippedLogs();

    const requests = fetchMock.mock.calls.map(([, init]) => init);
    expect(requests.length).toBeGreaterThan(1);
    for (const init of requests) {
      expect(Buffer.byteLength(bodyOf(init))).toBeLessThanOrEqual(LOG_SHIPPING_MAX_REQUEST_BYTES);
    }
    const shipped = requests.flatMap(recordsIn).map(({ line }) => line);
    expect(shipped.flatMap((line) => (typeof line.id === "number" ? [line.id] : []))).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(shipped).toContainEqual(
      expect.objectContaining({ event: "log_shipping_recovered", droppedEvents: 1 }),
    );
    expect(localLines(warn)).toMatchObject([
      { event: "log_shipping_dropped", message: "log line exceeds the request size limit" },
    ]);
  });

  it("retries only what a partly delivered batch still owes", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch(async ({ attempt }) =>
      attempt === 2 ? new Response("busy", { status: 503 }) : new Response("{}"),
    );
    start();
    const quoted = '"'.repeat(LOG_SHIPPING_MAX_REQUEST_BYTES / 10);

    for (const id of [1, 2, 3]) evlog.logInfo("large", { id, quoted });
    const flushed = evlog.flushShippedLogs();
    await vi.advanceTimersByTimeAsync(LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS);
    await flushed;

    expect(
      fetchMock.mock.calls.map(([, init]) => recordsIn(init).map(({ line }) => line.id)),
    ).toEqual([[1], [2], [2], [3]]);
    expect(localLines(warn)).toEqual([]);
  });

  it("warns once per outage, then ships the number of lines it lost", async () => {
    vi.useFakeTimers();
    let online = false;
    const fetchMock = stubFetch(async () =>
      online ? new Response("{}") : new Response(`denied ${TOKEN}`, { status: 503 }),
    );
    start();

    for (const id of [1, 2, 3]) evlog.logInfo("lost", { id });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(localLines(warn)).toHaveLength(1);
    expect(localLines(warn)[0]).toMatchObject({ event: "log_shipping_dropped" });
    expect(String(localLines(warn)[0]?.message)).toContain("503");
    expect(JSON.stringify(localLines(warn))).not.toContain(TOKEN);
    const callsWhileOffline = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchMock).toHaveBeenCalledTimes(callsWhileOffline);

    online = true;
    evlog.logInfo("back", { id: 4 });
    await vi.advanceTimersByTimeAsync(20_000);

    const shipped = fetchMock.mock.calls
      .slice(callsWhileOffline)
      .flatMap(([, init]) => recordsIn(init))
      .map(({ line }) => line);
    expect(shipped).toMatchObject([
      { event: "back", id: 4 },
      { event: "log_shipping_recovered", droppedEvents: 4 },
    ]);
    expect(localLines(info).map((line) => line.event)).toEqual([
      "lost",
      "lost",
      "lost",
      "back",
      "log_shipping_recovered",
    ]);
  });

  it("stops waiting for a hung endpoint at the shutdown limit", async () => {
    vi.useFakeTimers();
    stubFetch(() => new Promise<Response>(() => {}));
    start();

    evlog.logInfo("shutdown");
    evlog.logInfo("closed");
    let settled = false;
    const flushed = evlog.flushShippedLogs().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushed;

    expect(localLines(warn)).toMatchObject([
      { event: "log_shipping_shutdown_incomplete", unsentEvents: 2 },
    ]);
  });

  it.each([
    ["line count", LOG_SHIPPING_MAX_QUEUED_LINES + 53, "x"],
    ["size", 20, '"'.repeat(LOG_SHIPPING_MAX_REQUEST_BYTES / 20)],
  ])("caps queued lines by %s and counts every line it drops", async (_limit, count, text) => {
    vi.useFakeTimers();
    const online = deferred<void>();
    const fetchMock = stubFetch(async () => {
      await online.promise;
      return new Response("{}");
    });
    start();

    for (let id = 1; id <= count; id += 1) evlog.logInfo("queued", { id, text });
    expect(localLines(warn)).toMatchObject([
      { event: "log_shipping_dropped", message: "log shipping buffer is full" },
    ]);
    const flushed = evlog.flushShippedLogs();
    await vi.advanceTimersByTimeAsync(LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS);
    await flushed;
    const unsentEvents = Number(localLines(warn).at(-1)?.unsentEvents);

    online.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    await evlog.flushShippedLogs();

    const requests = fetchMock.mock.calls.map(([, init]) => init);
    const shipped = requests.flatMap(recordsIn).map(({ line }) => line);
    const recoveries = shipped.filter((line) => line.event === "log_shipping_recovered");
    const printed = [...localLines(info), ...localLines(warn)];
    expect(recoveries).toMatchObject([{ droppedEvents: printed.length - shipped.length }]);
    expect(unsentEvents).toBeGreaterThan(0);
    expect(unsentEvents).toBeLessThan(count);
    expect(unsentEvents).toBeLessThanOrEqual(LOG_SHIPPING_MAX_QUEUED_LINES);
    expect(
      requests.reduce((total, init) => total + Buffer.byteLength(bodyOf(init)), 0),
    ).toBeLessThanOrEqual(LOG_SHIPPING_MAX_QUEUED_BYTES);
  });

  it.each([
    ["a clean close", async () => ({ close: async () => undefined }), 0],
    [
      "a failed close",
      async () => ({ close: async () => Promise.reject(new Error("close failed")) }),
      1,
    ],
    ["a failed start", async () => Promise.reject(new Error("port in use")), 1],
  ])("exits only after the last lines arrive following %s", async (_case, startServer, code) => {
    const requested = deferred<void>();
    const delivered = deferred<Response>();
    const exited = deferred<unknown>();
    stubFetch(() => {
      requested.resolve();
      return delivered.promise;
    });
    vi.spyOn(process, "once").mockImplementation((signal, listener) => {
      if (signal === "SIGTERM") listener(signal);
      return process;
    });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const exit = vi.spyOn(process, "exit").mockImplementation((exitCode) => {
      exited.resolve(exitCode);
      return undefined as never;
    });
    const { projectToken, host, processRole: role } = { ...shipTo, processRole: "web" as const };
    const cfg = makeTestConfig({
      runtime: { role },
      logging: { level: "info", pretty: false, redact: true },
      posthog: { projectToken, host },
    });
    vi.resetModules();
    vi.doMock("../src/settings/index.ts", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      loadConfig: async () => cfg,
    }));
    vi.doMock("../src/analytics/index.ts", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      initAnalytics: async () => undefined,
    }));
    vi.doMock("../src/github/appAuth.ts", () => ({ prewarmAppBotIdentity: () => undefined }));
    vi.doMock("../src/server.ts", () => ({ startWebhookServer: startServer }));

    try {
      await import("../src/index.ts");
      await requested.promise;
      await new Promise((resolve) => setImmediate(resolve));
      expect(exit).not.toHaveBeenCalled();

      delivered.resolve(new Response("{}"));
      await expect(exited.promise).resolves.toBe(code);
    } finally {
      for (const module of ["settings/index", "analytics/index", "github/appAuth", "server"]) {
        vi.doUnmock(`../src/${module}.ts`);
      }
      vi.resetModules();
    }
  });
});
