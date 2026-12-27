import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../src/errors/appError.ts";
import { ENV, type Config } from "../src/settings/index.ts";
import { CONFIG_BASE_ENV, loadConfigWithBaseEnv as load } from "./helpers/config.ts";
import { TEST_PRIVATE_KEY_PEM } from "./helpers/testKey.ts";

describe("loadConfig validation", () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("applies documented defaults", async () => {
    const cfg = await load({});
    expect(cfg.runtime.port).toBe(3000);
    expect(cfg.provider.promptTimeoutMs).toBe(300_000);
    expect(cfg.review.specialistTimeoutMs).toBe(900_000);
    expect(cfg.review.testsEvidence).toBe(false);
    expect(cfg.review.checkFailSeverity).toBe("P2");
    expect(cfg.provider.retryMax).toBe(2);
    expect(cfg.provider.maxRetryDelayMs).toBe(60_000);
    expect(cfg.queue.retryLimit).toBe(3);
    expect(cfg.queue.heartbeatSeconds).toBe(60);
    expect(cfg.queue.shutdownDrainTimeoutSeconds).toBe(25);
    expect(cfg.retention.enabled).toBe(true);
    expect(cfg.retention.cron).toBe("17 3 * * *");
    expect(cfg.logging.redact).toBe(true);
    expect(cfg.runtime.role).toBe("web");
    expect(cfg.logging.level).toBe("info");
    expect([...cfg.associations.slashAllowed]).toEqual(["OWNER", "MEMBER", "COLLABORATOR"]);
    expect([...cfg.associations.maintainerDecision]).toEqual(["OWNER", "MEMBER", "COLLABORATOR"]);
    expect(cfg.ask.actorMaxOutstanding).toBe(2);
    expect(cfg.ask.repositoryMaxOutstanding).toBe(8);
    expect(cfg.ask.installationMaxOutstanding).toBe(32);
    expect(cfg.ask.providerBudgetTokens).toBe(0);
    expect(cfg.ask.providerReservationTokens).toBe(16_384);
  });

  it("loads when retired trace, code index, and review recovery variables are set", async () => {
    const withValues = await load({
      TRACES_MODE: "metadata",
      TRACES_RETENTION_SECONDS: "86400",
      TRACES_BUFFER_MAX_SPANS: "32",
      CODE_INDEX_MODE: "fts",
      CODE_INDEX_WAIT_MS: "1000",
      CODE_INDEX_RETENTION_SECONDS: "3600",
      REVIEW_RECOVERY_ENABLED: "true",
    });
    expect(withValues.runtime.role).toBe("web");
    const withFalse = await load({ REVIEW_RECOVERY_ENABLED: "false" });
    expect(withFalse.runtime.role).toBe("web");
    const withEmpty = await load({ TRACES_MODE: "", REVIEW_RECOVERY_ENABLED: "" });
    expect(withEmpty.runtime.role).toBe("web");
  });

  it("rejects a non-numeric positive knob", async () => {
    await expect(load({ PROVIDER_PROMPT_TIMEOUT_MS: "abc" })).rejects.toThrow(
      /PROVIDER_PROMPT_TIMEOUT_MS must be a positive number/,
    );
  });

  it("rejects a non-integer provider retry count", async () => {
    await expect(load({ PI_PROVIDER_RETRY_MAX: "1.5" })).rejects.toThrow(
      /PI_PROVIDER_RETRY_MAX must be zero or a non-negative integer/,
    );
  });

  it("allows zero to disable provider transport retry", async () => {
    const cfg = await load({ PI_PROVIDER_RETRY_MAX: "0" });
    expect(cfg.provider.retryMax).toBe(0);
  });

  it("rejects a provider retry delay cap at or above the inactivity cap", async () => {
    await expect(
      load({
        PI_PROVIDER_MAX_RETRY_DELAY_MS: "300000",
        PROVIDER_PROMPT_TIMEOUT_MS: "300000",
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_number");
      expect((error as AppError).message).toContain(
        "PI_PROVIDER_MAX_RETRY_DELAY_MS must be less than PROVIDER_PROMPT_TIMEOUT_MS",
      );
      return true;
    });
    await expect(
      load({
        PI_PROVIDER_MAX_RETRY_DELAY_MS: "310000",
        PROVIDER_PROMPT_TIMEOUT_MS: "300000",
      }),
    ).rejects.toThrow(
      /PI_PROVIDER_MAX_RETRY_DELAY_MS must be less than PROVIDER_PROMPT_TIMEOUT_MS/,
    );
  });

  it("allows zero for zero-or-positive knobs", async () => {
    const cfg = await load({ QUEUE_RETRY_LIMIT: "0" });
    expect(cfg.queue.retryLimit).toBe(0);
  });

  it("rejects zero for positive-only knobs", async () => {
    await expect(load({ REVIEW_CONCURRENCY: "0" })).rejects.toThrow(
      /REVIEW_CONCURRENCY must be a positive number/,
    );
  });

  it("rejects invalid ask quota integers", async () => {
    await expect(load({ ASK_ACTOR_MAX_OUTSTANDING: "1.5" })).rejects.toThrow(
      /ASK_ACTOR_MAX_OUTSTANDING must be a positive integer/,
    );
    await expect(load({ ASK_PROVIDER_BUDGET_TOKENS: "-1" })).rejects.toThrow(
      /ASK_PROVIDER_BUDGET_TOKENS must be zero or a non-negative integer/,
    );
  });

  it("keeps provider reservations within an enabled budget", async () => {
    await expect(
      load({ ASK_PROVIDER_BUDGET_TOKENS: "100", ASK_PROVIDER_RESERVATION_TOKENS: "101" }),
    ).rejects.toThrow(/ASK_PROVIDER_RESERVATION_TOKENS must not exceed ASK_PROVIDER_BUDGET_TOKENS/);
  });

  it("enforces the heartbeat floor", async () => {
    await expect(load({ QUEUE_HEARTBEAT_SECONDS: "5" })).rejects.toThrow(
      /QUEUE_HEARTBEAT_SECONDS must be at least 10/,
    );
  });

  it.each([
    ["LOG_REDACT", (c: Config) => c.logging.redact] as const,
    ["AGENT_EVENTS_ENABLED", (c: Config) => c.agentEvents.enabled] as const,
    ["RETENTION_ENABLED", (c: Config) => c.retention.enabled] as const,
    ["REVIEW_TESTS_EVIDENCE", (c: Config) => c.review.testsEvidence] as const,
  ])("parses boolean knob %s as strict true/false", async (name, field) => {
    expect(field(await load({ [name]: "false" }))).toBe(false);
    expect(field(await load({ [name]: "true" }))).toBe(true);
    await expect(load({ [name]: "1" })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_enum");
      expect((error as AppError).context).toMatchObject({ name });
      return true;
    });
  });

  it("treats empty strict boolean env as the default", async () => {
    const cfg = await load({ LOG_REDACT: "", AGENT_EVENTS_ENABLED: "   " });
    expect(cfg.logging.redact).toBe(true);
    expect(cfg.agentEvents.enabled).toBe(true);
  });

  it("parses LOG_PRETTY with the same strict boolean rules", async () => {
    expect((await load({ LOG_PRETTY: "false" })).logging.pretty).toBe(false);
    expect((await load({ LOG_PRETTY: "true" })).logging.pretty).toBe(true);
    await expect(load({ LOG_PRETTY: "yes" })).rejects.toThrow(
      /LOG_PRETTY must be one of true, false/,
    );
  });

  it.each(["P0", "P1", "P2", "P3"])("loads check fail severity %s", async (value) => {
    expect((await load({ REVIEW_CHECK_FAIL_SEVERITY: value })).review.checkFailSeverity).toBe(
      value,
    );
  });

  it.each(["p2", "HIGH", "off", ""])("rejects check fail severity %j", async (value) => {
    await expect(load({ REVIEW_CHECK_FAIL_SEVERITY: value })).rejects.toMatchObject({
      code: "config.invalid_enum",
      context: { name: "REVIEW_CHECK_FAIL_SEVERITY" },
    });
  });

  it("rejects an invalid enum", async () => {
    await expect(load({ ROLE: "bad" })).rejects.toThrow(/ROLE must be one of web, worker/);
  });

  it("normalizes slash command author associations", async () => {
    const cfg = await load({ SLASH_ALLOWED_ASSOCIATIONS: " owner, collaborator " });

    expect([...cfg.associations.slashAllowed]).toEqual(["OWNER", "COLLABORATOR"]);
  });

  it("allows slash command association opt-out with star", async () => {
    const cfg = await load({ SLASH_ALLOWED_ASSOCIATIONS: "*" });

    expect([...cfg.associations.slashAllowed]).toEqual(["*"]);
  });

  it("rejects unknown slash command author associations", async () => {
    await expect(load({ SLASH_ALLOWED_ASSOCIATIONS: "OWNER,STRANGER" })).rejects.toThrow(
      /SLASH_ALLOWED_ASSOCIATIONS must be/,
    );
  });

  it("normalizes and validates maintainer decision associations without wildcard access", async () => {
    const cfg = await load({ MAINTAINER_DECISION_ASSOCIATIONS: "owner, collaborator" });
    expect([...cfg.associations.maintainerDecision]).toEqual(["OWNER", "COLLABORATOR"]);
  });

  it.each(["", "   ", "*", "*,OWNER", "OWNER,*", "OWNER,,MEMBER"])(
    "rejects invalid maintainer decision association value %j",
    async (value) => {
      await expect(load({ MAINTAINER_DECISION_ASSOCIATIONS: value })).rejects.toSatisfy(
        (error: unknown) => {
          expect(error).toBeInstanceOf(AppError);
          expect((error as AppError).code).toBe("config.invalid_enum");
          expect((error as AppError).context).toMatchObject({
            name: "MAINTAINER_DECISION_ASSOCIATIONS",
          });
          return true;
        },
      );
    },
  );

  it.each(["1", "7224", "65535"])("accepts valid PORT %s", async (value) => {
    expect((await load({ PORT: value })).runtime.port).toBe(Number(value));
  });

  it("uses the default PORT when blank", async () => {
    expect((await load({ PORT: "" })).runtime.port).toBe(3000);
    expect((await load({ PORT: "   " })).runtime.port).toBe(3000);
  });

  it.each(["-1", "65536", "3000.5", "abc"])("rejects invalid PORT %j", async (value) => {
    await expect(load({ PORT: value })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_number");
      expect((error as AppError).context).toMatchObject({ name: "PORT" });
      return true;
    });
  });

  it("rejects PORT 0", async () => {
    await expect(load({ PORT: "0" })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_number");
      expect((error as AppError).context).toMatchObject({ name: "PORT" });
      return true;
    });
  });

  it.each(["17 3 * * *", "*/5 * * * *", "@daily", " 0 4 * * * "])(
    "accepts valid RETENTION_CRON %j",
    async (value) => {
      expect((await load({ RETENTION_CRON: value })).retention.cron).toBe(value.trim());
    },
  );

  it("uses the default RETENTION_CRON when blank", async () => {
    expect((await load({ RETENTION_CRON: "" })).retention.cron).toBe("17 3 * * *");
    expect((await load({ RETENTION_CRON: "   " })).retention.cron).toBe("17 3 * * *");
  });

  it.each(["not a cron", "* * * * * * *"])("rejects invalid RETENTION_CRON %j", async (value) => {
    await expect(load({ RETENTION_CRON: value })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_cron");
      expect((error as AppError).context).toMatchObject({ name: "RETENTION_CRON" });
      return true;
    });
  });

  it.each(["debug", "info", "warn", "error"])("accepts LOG_LEVEL %s", async (value) => {
    expect((await load({ LOG_LEVEL: value })).logging.level).toBe(value);
  });

  it.each(["trace", "INFO", "", "   "])("rejects invalid LOG_LEVEL %j", async (value) => {
    await expect(load({ LOG_LEVEL: value })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_enum");
      expect((error as AppError).context).toMatchObject({ name: "LOG_LEVEL" });
      return true;
    });
  });

  it("defaults verification concurrency to 3", async () => {
    const cfg = await load({});
    expect(cfg.concurrency.verification).toBe(3);
  });

  it("treats blank numeric env as the default", async () => {
    const cfg = await load({
      PORT: "",
      QUEUE_RETRY_LIMIT: "",
      AGENT_EVENTS_RETENTION_SECONDS: "",
      RETENTION_CRON: "",
    });
    expect(cfg.runtime.port).toBe(3000);
    expect(cfg.queue.retryLimit).toBe(3);
    expect(cfg.agentEvents.retentionSeconds).toBe(2_592_000);
    expect(cfg.retention.cron).toBe("17 3 * * *");
  });

  it("throws config.missing_env with the variable name in context", async () => {
    process.env = {
      ...CONFIG_BASE_ENV,
      GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
    };
    delete process.env[ENV.DATABASE_URL];
    const { loadConfig } = await import("../src/settings/index.ts");
    await expect(loadConfig()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.missing_env");
      expect((error as AppError).context).toEqual({ name: ENV.DATABASE_URL });
      return true;
    });
  });
});
