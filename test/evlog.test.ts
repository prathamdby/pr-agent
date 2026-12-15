import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../src/errors/appError.ts";
import * as evlog from "../src/evlog.ts";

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
});
