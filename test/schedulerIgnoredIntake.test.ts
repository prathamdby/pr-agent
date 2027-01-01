import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkScheduler } from "../src/agentWork/runtime.ts";
import { processWebhookPostRequest } from "../src/server.ts";
import * as evlog from "../src/evlog.ts";
import * as appAuth from "../src/github/appAuth.ts";
import * as githubPayload from "../src/webhook/parseGithubPayload.ts";
import { makeTestConfig } from "./helpers/config.ts";

const cfg = makeTestConfig({ webhook: { secret: "secret" } });
function request(event: string, body: Buffer, signature = true) {
  return {
    headers: {
      "x-github-event": event,
      "x-github-delivery": "d1",
      "x-hub-signature-256": signature
        ? `sha256=${crypto.createHmac("sha256", cfg.webhook.secret).update(body).digest("hex")}`
        : "sha256=bad",
    },
    rawBody: body,
  };
}
function run(
  req: { headers: Record<string, string | undefined>; rawBody: Buffer },
  submit: AgentWorkScheduler["submit"],
  runCfg = cfg,
) {
  return processWebhookPostRequest({
    cfg: runCfg,
    scheduler: { submit, ping: async () => true },
    request: req,
    intakeLog: evlog.createOperationLogger({ method: "POST", path: "/webhooks" }),
  });
}
describe("webhook request admission boundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each([
    ["ping", "{}", false, 401, "invalid signature"],
    ["ping", "{", false, 401, "invalid signature"],
    ["ping", "{", true, 400, "invalid json"],
    [
      "pull_request",
      JSON.stringify({
        action: "opened",
        installation: { id: 1 },
        repository: { id: 100, owner: { login: "o" }, name: "r" },
        pull_request: { number: 1.5, head: { sha: "a" } },
      }),
      true,
      422,
      "unprocessable entity",
    ],
    [
      "pull_request",
      JSON.stringify({
        action: "opened",
        installation: { id: 1 },
        repository: { id: 100, owner: { login: "o" }, name: "r" },
        pull_request: { number: 2147483648, head: { sha: "a" } },
      }),
      true,
      422,
      "unprocessable entity",
    ],
    [
      "pull_request",
      JSON.stringify({
        action: "opened",
        installation: { id: 1 },
        repository: { id: 100, owner: { login: "o" }, name: "r" },
        pull_request: { number: "bad", head: { sha: "a" } },
      }),
      true,
      422,
      "unprocessable entity",
    ],
  ] as const)(
    "rejects %s before durable submission: status=%s",
    async (event, body, signature, status, responseBody) => {
      const submit = vi.fn(async () => undefined);
      expect(await run(request(event, Buffer.from(body), signature), submit)).toEqual({
        status,
        body: responseBody,
      });
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it("waits for durable submission before 200", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    let responded = false;
    const result = run(request("ping", Buffer.from("{}")), async () => {
      entered = true;
      await gate;
    }).then((value) => {
      responded = true;
      return value;
    });
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(responded).toBe(false);
    } finally {
      release();
    }
    expect(await result).toEqual({ status: 200, body: "ok" });
  });
  it("returns 503 and preserves the scheduler error channel", async () => {
    const record = vi.spyOn(evlog, "recordEvent");
    expect(
      await run(request("ping", Buffer.from("{}")), async () => {
        throw new Error("scheduler failed");
      }),
    ).toEqual({ status: 503, body: "service unavailable" });
    expect(
      record.mock.calls.some(
        (call) => call[1] === "webhook_handler_error" && call[2]?.message === "scheduler failed",
      ),
    ).toBe(true);
  });
  it("returns 503 and the existing timeout fields when pre-submit dispatch stalls", async () => {
    const record = vi.spyOn(evlog, "recordEvent");
    vi.spyOn(appAuth, "getAppBotIdentity").mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ login: "bot", userId: 1 }), 40)),
    );
    const tightCfg = makeTestConfig({ webhook: { secret: "secret", timeoutMs: 1 } });
    const body = Buffer.from(
      JSON.stringify({
        action: "created",
        installation: { id: 1 },
        repository: { id: 100, owner: { login: "o" }, name: "r" },
        issue: { number: 3, pull_request: {} },
        comment: { id: 99, user: { id: 7 }, author_association: "OWNER", body: "/review" },
      }),
    );
    expect(await run(request("issue_comment", body), async () => undefined, tightCfg)).toEqual({
      status: 503,
      body: "service unavailable",
    });
    expect(
      record.mock.calls.find((call) => call[1] === "webhook_timeout_budget_exceeded")?.[2],
    ).toMatchObject({ budgetMs: 1, responseBudgetMs: 1 });
  });
  it("returns 503 when payload parsing throws outside the codec", async () => {
    vi.spyOn(githubPayload, "parseGithubPayload").mockImplementation(() => {
      throw new TypeError("parse blew up");
    });
    const submit = vi.fn(async () => undefined);
    const body = Buffer.from(JSON.stringify({ action: "opened" }));
    expect(await run(request("pull_request", body), submit)).toEqual({
      status: 503,
      body: "service unavailable",
    });
    expect(submit).not.toHaveBeenCalled();
  });
  it("returns 200 when an uninterruptible submit outlasts the response budget", async () => {
    const tightCfg = makeTestConfig({ webhook: { secret: "secret", timeoutMs: 1 } });
    const submit = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(await run(request("ping", Buffer.from("{}")), submit, tightCfg)).toEqual({
      status: 200,
      body: "ok",
    });
    expect(submit).toHaveBeenCalledOnce();
  });
  it("keeps bot authentication failure ahead of association rejection", async () => {
    vi.spyOn(appAuth, "getAppBotIdentity").mockRejectedValue("auth failed");
    const body = Buffer.from(
      JSON.stringify({
        action: "created",
        installation: { id: 1 },
        repository: { id: 100, owner: { login: "o" }, name: "r" },
        issue: { number: 3, pull_request: {} },
        comment: { id: 99, user: { id: 7 }, author_association: "NONE", body: "/review" },
      }),
    );
    const submit = vi.fn(async () => undefined);
    expect(await run(request("issue_comment", body), submit)).toEqual({
      status: 503,
      body: "service unavailable",
    });
    expect(submit).not.toHaveBeenCalled();
  });
  it("returns 200 without waiting for successful log emission", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const emit = vi.spyOn(evlog, "emitOperationLogger").mockImplementation(async () => gate);
    try {
      expect(await run(request("ping", Buffer.from("{}")), async () => undefined)).toEqual({
        status: 200,
        body: "ok",
      });
      expect(emit).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });
  it("logs safe metadata without raw body text for invalid webhook JSON", async () => {
    const marker = "distinctive-malformed-webhook-payload-token";
    const body = Buffer.from(`{"secret":"${marker}"`);
    const contentType = "application/json; charset=utf-8";
    const recordEventSpy = vi.spyOn(evlog, "recordEvent");
    const submit = vi.fn(async () => undefined);
    const baseReq = request("ping", body, true);
    const req = {
      ...baseReq,
      headers: {
        ...baseReq.headers,
        "content-type": contentType,
      },
    };
    expect(await run(req, submit)).toEqual({
      status: 400,
      body: "invalid json",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(recordEventSpy).toHaveBeenCalledWith(
      expect.anything(),
      "invalid_json",
      {
        message: "Invalid JSON body",
        bodyBytes: body.byteLength,
        contentType,
      },
      "warn",
    );
    expect(JSON.stringify(recordEventSpy.mock.calls)).not.toContain(marker);
  });
});
