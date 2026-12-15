import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import type { PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import { DeliveryTx } from "../../src/agentWork/intake/delivery.ts";
import { verifyGithubWebhookSignature } from "../../src/webhook/parseGithubPayload.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/webhook_intake.spock");

type DeliveryId = "D1" | "D2" | "D3";
type BodyHash = "B1" | "B2";

const BODY_PAYLOADS: Readonly<Record<BodyHash, Buffer>> = {
  B1: Buffer.from('{"action":"opened","number":101}'),
  B2: Buffer.from('{"action":"synchronize","number":102}'),
};

function createWebhookSqlHarness() {
  const webhookEvents = new Map<string, { id: string; dedupeKey: string; bodySha256: string }>();
  const replays = new Map<string, string>();
  const duplicates: Array<{ dedupeKey: string; reason: string }> = [];

  const client = {
    async query(sql: string, params: readonly unknown[] = []) {
      const text = sql.trim();
      if (text.startsWith("INSERT INTO webhook_events")) {
        const id = String(params[0]);
        const dedupeKey = String(params[1]);
        const bodySha256 = String(params[4]);
        for (const row of webhookEvents.values()) {
          if (row.dedupeKey === dedupeKey) return { rows: [], rowCount: 0 };
        }
        webhookEvents.set(id, { id, dedupeKey, bodySha256 });
        return { rows: [{ id }], rowCount: 1 };
      }
      if (text.startsWith("INSERT INTO webhook_event_replays")) {
        const bodySha256 = String(params[0]);
        const eventId = String(params[1]);
        if (replays.has(bodySha256)) return { rows: [], rowCount: 0 };
        replays.set(bodySha256, eventId);
        return { rows: [{ body_sha256: bodySha256 }], rowCount: 1 };
      }
      if (text.startsWith("DELETE FROM webhook_events")) {
        const id = String(params[0]);
        const existed = webhookEvents.delete(id);
        return { rows: [], rowCount: existed ? 1 : 0 };
      }
      if (text.startsWith("INSERT INTO webhook_delivery_duplicates")) {
        duplicates.push({ dedupeKey: String(params[4]), reason: String(params[5]) });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in webhook intake harness: ${text}`);
    },
  } as unknown as PoolClient;

  return {
    client,
    eventsCount: () => webhookEvents.size,
    replaysCount: () => replays.size,
    duplicatesCount: () => duplicates.length,
    lastDuplicateReason: () => duplicates.at(-1)?.reason ?? null,
    hasDeliveryKey: (d: DeliveryId) => {
      const target = `delivery:${d}`;
      for (const row of webhookEvents.values()) {
        if (row.dedupeKey === target) return true;
      }
      return false;
    },
    hasBodyKey: (b: BodyHash) => {
      const target = `body:${crypto.createHash("sha256").update(BODY_PAYLOADS[b]).digest("hex")}`;
      for (const row of webhookEvents.values()) {
        if (row.dedupeKey === target) return true;
      }
      return false;
    },
    hasBody: (b: BodyHash) => {
      const sha = crypto.createHash("sha256").update(BODY_PAYLOADS[b]).digest("hex");
      return replays.has(sha);
    },
  };
}

const stepGen = gen.oneOf(
  gen.constant({ kind: "invalid_sig" } as const),
  gen.record({
    kind: gen.constant("with_id" as const),
    deliveryId: gen.constantFrom("D1" as const, "D2" as const, "D3" as const),
    body: gen.constantFrom("B1" as const, "B2" as const),
  }),
  gen.record({
    kind: gen.constant("without_id" as const),
    body: gen.constantFrom("B1" as const, "B2" as const),
  }),
);

export const webhookIntakeTarget: FuzzTarget = {
  name: "webhook-intake",
  spec: "spec/webhook_intake.spock",
  description:
    "Fuzzes DeliveryTx.insert deduplication, replay rollback, and HMAC signature verification against webhook_intake.spock",
  async run(options: PropertyOptions) {
    await property(
      gen.string({ minLength: 1, maxLength: 64 }),
      gen.string({ minLength: 0, maxLength: 256 }),
      gen.string({ minLength: 1, maxLength: 64 }),
      (secret, payload, otherSecret) => {
        const rawBody = Buffer.from(payload, "utf8");
        const validSig = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, validSig), true);
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, undefined), false);
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, ""), false);
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, validSig.slice(7)), false);
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, `${validSig}00`), false);
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, validSig.slice(0, -1)), false);
        const mutated = Buffer.from(`${payload}!`, "utf8");
        assert.equal(verifyGithubWebhookSignature(secret, mutated, validSig), false);
        if (otherSecret !== secret) {
          assert.equal(verifyGithubWebhookSignature(otherSecret, rawBody, validSig), false);
        }
      },
    ).run({
      ...options,
      name: "webhook-hmac-signature-verification",
      testCommand: "npm run fuzz -- webhook-intake",
    });

    await property(gen.array(stepGen, { minLength: 1, maxLength: 6 }), async (steps) => {
      const secret = "fuzz-webhook-secret";
      const db = createWebhookSqlHarness();
      let workItemsCreated = 0;
      let lastOutcome:
        | "None"
        | "Accepted"
        | "DupDeliveryKey"
        | "DupBodyKey"
        | "DupBodyReplay"
        | "RejectedSig" = "None";

      const snapshot = () => ({
        seen_delivery: {
          D1: db.hasDeliveryKey("D1"),
          D2: db.hasDeliveryKey("D2"),
          D3: db.hasDeliveryKey("D3"),
        },
        seen_body_key: {
          B1: db.hasBodyKey("B1"),
          B2: db.hasBodyKey("B2"),
        },
        seen_body: {
          B1: db.hasBody("B1"),
          B2: db.hasBody("B2"),
        },
        webhook_events_count: db.eventsCount(),
        replay_rows_count: db.replaysCount(),
        duplicate_records_count: db.duplicatesCount(),
        work_items_created: workItemsCreated,
        last_outcome: lastOutcome,
      });

      const trace = createSpockTrace().init(snapshot());

      for (const step of steps) {
        if (step.kind === "invalid_sig") {
          const ok = verifyGithubWebhookSignature(
            secret,
            BODY_PAYLOADS.B1,
            "sha256=0000000000000000000000000000000000000000000000000000000000000000",
          );
          assert.equal(ok, false);
          lastOutcome = "RejectedSig";
          trace.step(snapshot(), "deliver_invalid_sig", []);
          continue;
        }

        const rawBody = BODY_PAYLOADS[step.body];
        const sig = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
        assert.equal(verifyGithubWebhookSignature(secret, rawBody, sig), true);

        const tx = new DeliveryTx(db.client, {
          ...(step.kind === "with_id" ? { delivery: step.deliveryId } : {}),
          event: "pull_request",
          rawBody,
        });
        const res = await tx.insert("review_enqueued");
        if (!res.duplicate) {
          workItemsCreated += 1;
          lastOutcome = "Accepted";
        } else {
          const reason = db.lastDuplicateReason();
          if (reason === "delivery_key") lastOutcome = "DupDeliveryKey";
          else if (reason === "body_key") lastOutcome = "DupBodyKey";
          else lastOutcome = "DupBodyReplay";
        }

        trace.step(
          snapshot(),
          step.kind === "with_id" ? "deliver_with_id" : "deliver_without_id",
          step.kind === "with_id" ? [step.deliveryId, step.body] : [step.body],
        );
      }

      assertConformsSync(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "webhook-intake-dedupe-conformance",
      testCommand: "npm run fuzz -- webhook-intake",
    });
  },
};
