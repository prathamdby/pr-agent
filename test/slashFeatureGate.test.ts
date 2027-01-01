import { DeliveryTx } from "../src/agentWork/intake/delivery.ts";
import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import {
  applySlashCommandIntake as applySlash,
  type SlashCommandInput,
} from "../src/agentWork/intake/slashIntake.ts";
import type { AckJobData } from "../src/agentWork/types.ts";
import { makeTestConfig } from "./helpers/config.ts";

const features = makeTestConfig().features;

function makeInput(command: string, overrides: Partial<SlashCommandInput> = {}): SlashCommandInput {
  return {
    headers: {
      event: "issue_comment",
      delivery: `d-${command}`,
      rawBody: Buffer.from("{}"),
    },
    installationId: 42,
    owner: "acme",
    repo: "app",
    prNumber: 7,
    commentId: 1000,
    commenterId: 11,
    body: `/${command}`,
    command,
    replyTarget: { kind: "prConversation", prNumber: 7 },
    ...overrides,
  };
}

function makeClient(): PoolClient {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("INSERT INTO agent_work_items")) {
        return { rows: [{ id: "work-1", created: true }] };
      }
      return { rows: [] };
    }),
  } as unknown as PoolClient;
}

function makeBoss(sent: { queue: string; data: unknown }[]): PgBoss {
  return {
    send: vi.fn(async (queue: string, data: unknown) => {
      sent.push({ queue, data });
      return "job-1";
    }),
    findJobs: vi.fn(async () => []),
    deleteJob: vi.fn(async () => ({ rows: [] })),
    cancel: vi.fn(async () => ({ rows: [] })),
  } as unknown as PgBoss;
}

describe("slash command feature gating", () => {
  it.each(["ask", "describe", "verify"] as const)(
    "replies with a disabled notice for /%s when its feature is off",
    async (command) => {
      const sent: { queue: string; data: unknown }[] = [];
      const boss = makeBoss(sent);
      const offFeatures = {
        ...features,
        ask: "off",
        describe: "off",
        verification: "off",
      } as const;

      const events = await applySlashCommandIntake(
        boss,
        makeClient(),
        makeInput(command),
        offFeatures,
      );

      expect(events.map((event) => event.name)).toContain("ignored_disabled_slash_command");
      const ack = sent[0]?.data as AckJobData;
      expect(ack.reply?.body).toBe(
        `\`/${command}\` is disabled on this deployment (\`FEATURE_*\` settings; see docs/features.md).`,
      );
    },
  );

  it("still enqueues /review when all other features are off", async () => {
    const sent: { queue: string; data: unknown }[] = [];
    const boss = makeBoss(sent);

    const events = await applySlashCommandIntake(boss, makeClient(), makeInput("review"), {
      ...features,
      ask: "off",
      describe: "off",
    });

    expect(events.map((event) => event.name)).toContain("agent_work_enqueued");
  });

  it("enqueues /describe normally when the feature is manual", async () => {
    const sent: { queue: string; data: unknown }[] = [];
    const boss = makeBoss(sent);

    const events = await applySlashCommandIntake(boss, makeClient(), makeInput("describe"), {
      ...features,
      describe: "manual",
    });

    expect(events.map((event) => event.name)).toContain("agent_work_enqueued");
  });

  it.each(["manual", "auto"] as const)(
    "enqueues /verify normally when verification is %s",
    async (mode) => {
      const sent: { queue: string; data: unknown }[] = [];
      const boss = makeBoss(sent);

      const events = await applySlashCommandIntake(boss, makeClient(), makeInput("verify"), {
        ...features,
        verification: mode,
      });

      expect(events.map((event) => event.name)).toContain("agent_work_enqueued");
    },
  );

  it("records an authorized /dismiss finding through the ledger hook", async () => {
    const sent: { queue: string; data: unknown }[] = [];
    const boss = makeBoss(sent);
    const dismissed: string[] = [];
    const findingId = "f_0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    const events = await applySlashCommandIntake(
      boss,
      makeClient(),
      makeInput("dismiss", {
        body: `/dismiss ${findingId}`,
        maintainerAuthorized: true,
        commenterLogin: "maintainer",
      }),
      features,
      async ({ findingId: requested }) => {
        dismissed.push(requested);
        return { kind: "dismissed" as const };
      },
    );
    expect(dismissed).toEqual([findingId]);
    expect(events.map((event) => event.name)).toContain("finding_dismissed");
    const ack = sent[0]?.data as AckJobData;
    expect(ack.reply?.body).toContain(findingId);
  });

  it("rejects /dismiss without maintainer authorization or finding id", async () => {
    const sent: { queue: string; data: unknown }[] = [];
    const boss = makeBoss(sent);
    const events = await applySlashCommandIntake(
      boss,
      makeClient(),
      makeInput("dismiss", { body: "/dismiss f_0123456789ABCDEFGHJKMNPQRSTVWXYZ" }),
      features,
      async () => ({ kind: "dismissed" as const }),
    );
    expect(events.map((event) => event.name)).toContain("ignored_unauthorized_slash");
    const unauthorizedAck = sent[0]?.data as AckJobData;
    expect(unauthorizedAck.reply?.body).toBe("Only maintainers can dismiss findings.");

    const missingSent: { queue: string; data: unknown }[] = [];
    const missingEvents = await applySlashCommandIntake(
      makeBoss(missingSent),
      makeClient(),
      makeInput("dismiss", { body: "/dismiss", maintainerAuthorized: true }),
      features,
      async () => ({ kind: "dismissed" as const }),
    );
    expect(missingEvents.map((event) => event.name)).toContain(
      "ignored_slash_dismiss_missing_finding_id",
    );
    const missingAck = missingSent[0]?.data as AckJobData;
    expect(missingAck.reply?.body).toBe("Usage: `/dismiss <finding_id>`.");
  });

  it("reports unavailable /dismiss without a ledger hook", async () => {
    const sent: { queue: string; data: unknown }[] = [];
    const boss = makeBoss(sent);
    const events = await applySlashCommandIntake(
      boss,
      makeClient(),
      makeInput("dismiss", {
        body: "/dismiss f_0123456789ABCDEFGHJKMNPQRSTVWXYZ",
        maintainerAuthorized: true,
      }),
      features,
    );
    expect(events.map((event) => event.name)).toContain("ignored_slash_dismiss_unavailable");
    const ack = sent[0]?.data as AckJobData;
    expect(ack.reply?.body).toBe("Finding dismissal is not available on this deployment.");
  });
});

function applySlashCommandIntake(
  boss: PgBoss,
  client: PoolClient,
  input: SlashCommandInput,
  features: import("../src/settings/index.ts").Features,
  dismissFinding?: import("../src/agentWork/intake/slashIntake.ts").DismissFindingHook,
) {
  return applySlash(
    boss,
    new DeliveryTx(client, input.headers),
    input,
    features,
    undefined,
    dismissFinding,
  );
}
