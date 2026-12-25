import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import {
  createDescriptionWorkItem,
  createVerificationWorkItem,
  fetchActiveVerificationWorkItem,
} from "../src/agentWork/intake/workItemRepository.ts";

const ref = {
  owner: "o",
  repo: "r",
  prNumber: 1,
  installationId: 42,
  headSha: "sha",
} as const;

describe("createDescriptionWorkItem", () => {
  it("returns plain id for auto description", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [] });
    const client = { query } as unknown as PoolClient;

    const result = await createDescriptionWorkItem(client, {
      webhookEventId: "00000000-0000-0000-0000-000000000002",
      source: "auto",
      ref,
    });

    expect(typeof result).toBe("string");
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO agent_work_items"),
      expect.any(Array),
    );
    expect(String(query.mock.calls[0]?.[0])).not.toContain("ON CONFLICT");
  });
});

describe("createVerificationWorkItem", () => {
  it("persists pushBeforeSha on the verification payload when provided", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1, rows: [] });
    const client = { query } as unknown as PoolClient;
    const pushBeforeSha = "e".repeat(40);

    await createVerificationWorkItem(client, {
      webhookEventId: "00000000-0000-0000-0000-000000000006",
      ref,
      pushBeforeSha,
    });

    const params = query.mock.calls[0]?.[1] as unknown[];
    const payloadJson = params?.[params.length - 1];
    expect(typeof payloadJson).toBe("string");
    const payload = JSON.parse(String(payloadJson)) as { pushBeforeSha?: string };
    expect(payload.pushBeforeSha).toBe(pushBeforeSha);
  });

  it("uses slash priority and payload source for slash verification", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: "verify-1", created: true }] });
    const client = { query } as unknown as PoolClient;

    const result = await createVerificationWorkItem(client, {
      webhookEventId: "00000000-0000-0000-0000-000000000007",
      source: "slash",
      ref,
    });

    expect(result).toEqual({ created: true, id: "verify-1" });
    const params = query.mock.calls[0]?.[1] as unknown[];
    expect(params).toEqual(expect.arrayContaining(["verification", "slash", 50]));
    const payload = JSON.parse(String(params?.[params.length - 1])) as { source?: string };
    expect(payload.source).toBe("slash");
    expect(String(query.mock.calls[0]?.[0])).toContain(
      "ON CONFLICT (resource_key, type, review_lens)",
    );
    expect(String(query.mock.calls[0]?.[0])).toContain("type = 'verification'");
  });
});

describe("fetchActiveVerificationWorkItem", () => {
  it("returns the active verification id on hit", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ id: "v-1" }] });
    const client = { query } as unknown as PoolClient;

    await expect(fetchActiveVerificationWorkItem(client, "o/r#1")).resolves.toEqual({ id: "v-1" });
    expect(String(query.mock.calls[0]?.[0])).toContain("type = 'verification'");
    expect(String(query.mock.calls[0]?.[0])).toContain("status = ANY($2::text[])");
    expect(query.mock.calls[0]?.[1]).toEqual(["o/r#1", ["queued", "running"]]);
  });

  it("returns null when no verification work is active", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const client = { query } as unknown as PoolClient;

    await expect(fetchActiveVerificationWorkItem(client, "o/r#1")).resolves.toBeNull();
  });
});
