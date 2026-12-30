import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { IntakeCommand } from "../src/agentWork/intake/delivery.ts";
import type { WebhookHeaders } from "../src/agentWork/types.ts";
import { AppError } from "../src/errors/appError.ts";
import {
  checkOperatorEndpointUrl,
  isWeakWebhookSecret,
  loadConfig,
  type Config,
} from "../src/settings/index.ts";
import { createOperationLogger, initEvlog } from "../src/evlog.ts";
import {
  processWebhookPostRequest,
  startWebhookServerWithScheduler,
  type WebhookServerHandle,
} from "../src/server.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { TEST_PRIVATE_KEY_PEM } from "./helpers/testKey.ts";

const testCfg = makeTestConfig({
  webhook: { secret: "secret" },
});

function get(
  port: number,
  path: string,
  method = "GET",
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http
      .get({ hostname: "127.0.0.1", port, path, method }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      })
      .on("error", reject);
  });
}

function postSigned(
  port: number,
  path: string,
  body: Buffer,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": body.length,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function postChunked(
  port: number,
  path: string,
  chunks: readonly Buffer[],
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const responseChunks: Buffer[] = [];
    const resolveResponse = () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(responseChunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      if (sep < 0) {
        reject(new Error("chunked response ended before headers"));
        return;
      }
      const head = text.slice(0, sep);
      const body = text.slice(sep + 4);
      const statusLine = head.split("\r\n")[0] ?? "";
      const status = Number(statusLine.split(" ")[1] ?? 0);
      resolve({ status, body });
    };
    const rejectIfNoResponse = (error: Error) => {
      if (settled) return;
      if (responseChunks.length > 0) {
        resolveResponse();
        return;
      }
      settled = true;
      reject(error);
    };
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      const headerLines = Object.entries({
        "Content-Type": "application/json",
        "Transfer-Encoding": "chunked",
        ...headers,
      }).map(([name, value]) => `${name}: ${value}`);
      const reqHead = [
        `POST ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        ...headerLines,
        "Connection: close",
        "",
        "",
      ].join("\r\n");
      const chunkFrames = chunks.flatMap((chunk) => [
        Buffer.from(`${chunk.length.toString(16)}\r\n`),
        chunk,
        Buffer.from("\r\n"),
      ]);
      sock.end(Buffer.concat([Buffer.from(reqHead), ...chunkFrames, Buffer.from("0\r\n\r\n")]));
    });
    sock.on("data", (c) => responseChunks.push(Buffer.from(c)));
    sock.on("end", resolveResponse);
    sock.on("close", () => {
      if (settled) return;
      if (responseChunks.length > 0) {
        resolveResponse();
        return;
      }
      settled = true;
      reject(new Error("chunked socket closed before response"));
    });
    sock.on("error", rejectIfNoResponse);
  });
}

function postRaw(
  port: number,
  path: string,
  body: Buffer,
  headers: string[],
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      const headerLines = [];
      for (let i = 0; i < headers.length; i += 2) {
        headerLines.push(`${headers[i]}: ${headers[i + 1]}`);
      }
      const req = [
        `POST ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Content-Type: application/json`,
        `Content-Length: ${body.length}`,
        ...headerLines,
        "Connection: close",
        "",
        "",
      ].join("\r\n");
      sock.write(req);
      sock.write(body);
    });

    const chunks: Buffer[] = [];
    sock.on("data", (c) => chunks.push(Buffer.from(c)));
    sock.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      const head = text.slice(0, sep);
      const respBody = text.slice(sep + 4);
      const statusLine = head.split("\r\n")[0] ?? "";
      const status = Number(statusLine.split(" ")[1] ?? 0);
      resolve({ status, body: respBody });
    });
    sock.on("error", reject);
  });
}

function signBody(secret: string, body: Buffer): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

type Handle = WebhookServerHandle;

function startEffectServer({
  pingResult = true,
  cfg = testCfg,
  recordIgnored = async () => undefined,
  onSubmit,
}: {
  readonly pingResult?: boolean;
  readonly cfg?: Config;
  readonly recordIgnored?: (headers: WebhookHeaders) => Promise<void>;
  readonly onSubmit?: (command: IntakeCommand) => Promise<void>;
} = {}): Promise<Handle> {
  return startWebhookServerWithScheduler(
    { ...cfg, runtime: { ...cfg.runtime, port: 0 } },
    {
      submit: async (command) => {
        if (onSubmit) await onSubmit(command);
        await recordIgnored(command.kind === "slash" ? command.input.headers : command.headers);
      },
      ping: async () => pingResult,
    },
  );
}

async function stopEffectServer(handle: Handle) {
  await handle.close();
}

describe("effect webhook server (end-to-end)", () => {
  beforeAll(() => {
    initEvlog("error", { silent: true, suppressDrainWarning: true });
  });

  let handle: Handle | undefined;

  afterEach(async () => {
    if (!handle) return;
    await stopEffectServer(handle);
    handle = undefined;
  });

  it.each(["/health", "/health?probe=1"])("returns 200 plain ok for GET %s", async (path) => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const res = await get(addr.port, path);
    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
  });

  it.each(["/ready", "/ready?probe=1"])(
    "returns 200 ready for GET %s when the DB ping succeeds",
    async (path) => {
      handle = await startEffectServer({ pingResult: true });
      const addr = handle.server.address();
      if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
      const res = await get(addr.port, path);
      expect(res.status).toBe(200);
      expect(res.body).toBe("ready");
      expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    },
  );

  it.each(["/ready", "/ready?probe=1"])(
    "returns 503 not ready for GET %s when the DB ping fails",
    async (path) => {
      handle = await startEffectServer({ pingResult: false });
      const addr = handle.server.address();
      if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
      const res = await get(addr.port, path);
      expect(res.status).toBe(503);
      expect(res.body).toBe("not ready");
      expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    },
  );

  it("returns 404 for unknown GET path", async () => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const res = await get(addr.port, "/nope");
    expect(res.status).toBe(404);
    expect(res.body).toBe("");
  });

  it.each([
    ["HEAD", "/health"],
    ["OPTIONS", "/health"],
    ["POST", "/health"],
    ["POST", "/ready"],
    ["GET", "/webhooks"],
    ["GET", "/"],
    ["GET", "/nope?probe=1"],
  ])("returns an empty 404 for %s %s", async (method, path) => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const res = await get(addr.port, path, method);
    expect(res.status).toBe(404);
    expect(res.body).toBe("");
  });

  it.each(["/webhooks", "/webhooks?delivery=1"])(
    "accepts a signed ping at %s and returns 200 ok",
    async (path) => {
      handle = await startEffectServer();
      const addr = handle.server.address();
      if (typeof addr !== "object" || !addr?.port) throw new Error("no port");

      const body = Buffer.from(JSON.stringify({ zen: "smoke", installation: { id: 1 } }));
      const res = await postSigned(addr.port, path, body, {
        "x-hub-signature-256": signBody(testCfg.webhook.secret, body),
        "x-github-event": "ping",
        "x-github-delivery": "e2e-ping-1",
      });
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
    },
  );

  it.each([false, true])("accepts the exact UTF-8 byte cap with chunked=%s", async (chunked) => {
    const body = Buffer.from(JSON.stringify({ zen: "é", installation: { id: 1 } }));
    const intake: WebhookHeaders[] = [];
    handle = await startEffectServer({
      cfg: makeTestConfig({
        webhook: { secret: testCfg.webhook.secret, maxBodyBytes: body.length },
      }),
      recordIgnored: async (headers) => {
        intake.push(headers);
      },
    });
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const headers = {
      "x-hub-signature-256": signBody(testCfg.webhook.secret, body),
      "x-github-event": "ping",
      "x-github-delivery": "exact-byte-cap",
    };
    const split = body.indexOf(Buffer.from("é")) + 1;
    const res = chunked
      ? await postChunked(
          addr.port,
          "/webhooks",
          [body.subarray(0, split), body.subarray(split)],
          headers,
        )
      : await postSigned(addr.port, "/webhooks", body, headers);
    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
    expect(intake).toEqual([{ delivery: "exact-byte-cap", event: "ping", rawBody: body }]);
  });

  it("rejects an unsigned POST with 401 end-to-end", async () => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");

    const body = Buffer.from(JSON.stringify({ zen: "no-sig" }));
    const res = await postSigned(addr.port, "/webhooks", body, {});
    expect(res.status).toBe(401);
    expect(res.body).toBe("invalid signature");
  });

  it("rejects bodies over the configured Content-Length before signature checks", async () => {
    let recordIgnoredCalls = 0;
    handle = await startEffectServer({
      cfg: makeTestConfig({ webhook: { maxBodyBytes: 8 } }),
      recordIgnored: async () => {
        recordIgnoredCalls += 1;
      },
    });
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");

    const body = Buffer.from(JSON.stringify({ zen: "too large" }));
    const res = await postSigned(addr.port, "/webhooks", body, {
      "x-hub-signature-256": "sha256=bad",
      "x-github-event": "ping",
      "x-github-delivery": "too-large-content-length",
    });
    expect(res.status).toBe(413);
    expect(res.body).toBe("payload too large");
    expect(recordIgnoredCalls).toBe(0);
  });

  it("closes chunked bodies over the configured limit while reading", async () => {
    let recordIgnoredCalls = 0;
    const destroySpy = vi.spyOn(http.IncomingMessage.prototype, "destroy");
    handle = await startEffectServer({
      cfg: makeTestConfig({ webhook: { maxBodyBytes: 8 } }),
      recordIgnored: async () => {
        recordIgnoredCalls += 1;
      },
    });
    try {
      const addr = handle.server.address();
      if (typeof addr !== "object" || !addr?.port) throw new Error("no port");

      await expect(
        postChunked(addr.port, "/webhooks", [Buffer.from('{"zen":'), Buffer.from('"too large"}')], {
          "x-hub-signature-256": "sha256=bad",
          "x-github-event": "ping",
          "x-github-delivery": "too-large-chunked",
        }),
      ).rejects.toThrow("chunked response ended before headers");
      expect(recordIgnoredCalls).toBe(0);
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      destroySpy.mockRestore();
    }
  });

  it("handles duplicate x-hub-signature-256 headers gracefully (no crash; 401)", async () => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");

    const body = Buffer.from(JSON.stringify({ zen: "dup-headers" }));
    const realSig = signBody(testCfg.webhook.secret, body);
    const res = await postRaw(addr.port, "/webhooks", body, [
      "x-hub-signature-256",
      realSig,
      "x-hub-signature-256",
      "sha256=deadbeef",
      "x-github-event",
      "ping",
      "x-github-delivery",
      "dup-1",
    ]);
    expect(res.status).toBe(401);
    expect(res.body).toBe("invalid signature");
  });

  it("rejects duplicate x-github-delivery headers with 400", async () => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");

    const body = Buffer.from(JSON.stringify({ zen: "dup-delivery" }));
    const realSig = signBody(testCfg.webhook.secret, body);
    const res = await postRaw(addr.port, "/webhooks", body, [
      "x-hub-signature-256",
      realSig,
      "x-github-event",
      "ping",
      "x-github-delivery",
      "deliv-1",
      "x-github-delivery",
      "deliv-2",
    ]);
    expect(res.status).toBe(400);
    expect(res.body).toBe("duplicate delivery header");
  });

  it("verifies streamed chunked HMAC-SHA256 incrementally and applies hardened server timeouts", async () => {
    handle = await startEffectServer();
    expect(handle.server.requestTimeout).toBe(15_000);
    expect(handle.server.headersTimeout).toBe(10_000);
    expect(handle.server.keepAliveTimeout).toBe(5_000);
    expect(handle.server.maxConnections).toBe(256);

    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const body = Buffer.from(JSON.stringify({ zen: "chunked-stream", installation: { id: 1 } }));
    const sig = signBody(testCfg.webhook.secret, body);
    const res = await postChunked(
      addr.port,
      "/webhooks",
      [body.subarray(0, 10), body.subarray(10, 24), body.subarray(24)],
      {
        "x-hub-signature-256": sig,
        "x-github-event": "ping",
        "x-github-delivery": "chunked-hmac-1",
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
  });

  it("returns 422 unprocessable entity for a signed payload the codec rejects", async () => {
    handle = await startEffectServer();
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const body = Buffer.from(
      JSON.stringify({
        action: "opened",
        installation: { id: 1 },
        repository: { owner: { login: "o" }, name: "r" },
        pull_request: { number: "bad", head: { sha: "a" } },
      }),
    );
    const res = await postSigned(addr.port, "/webhooks", body, {
      "x-hub-signature-256": signBody(testCfg.webhook.secret, body),
      "x-github-event": "pull_request",
      "x-github-delivery": "e2e-unprocessable",
    });
    expect(res.status).toBe(422);
    expect(res.body).toBe("unprocessable entity");
  });

  it("returns 503 service unavailable when intake submit fails", async () => {
    handle = await startEffectServer({
      recordIgnored: async () => {
        throw new Error("scheduler failed");
      },
    });
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const body = Buffer.from(JSON.stringify({ zen: "smoke", installation: { id: 1 } }));
    const res = await postSigned(addr.port, "/webhooks", body, {
      "x-hub-signature-256": signBody(testCfg.webhook.secret, body),
      "x-github-event": "ping",
      "x-github-delivery": "e2e-intake-failed",
    });
    expect(res.status).toBe(503);
    expect(res.body).toBe("service unavailable");
  });

  it("replays built-in webhook fixtures via scripts/replay-webhook.mjs", async () => {
    const { execFile } = await import("node:child_process");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { promisify } = await import("node:util");
    const { parseGithubPayload } = await import("../src/webhook/parseGithubPayload.ts");
    const { toIntakeCommand } = await import("../src/webhook/intakeCommand.ts");
    const execFileAsync = promisify(execFile);
    const submitted = new Map<string, IntakeCommand>();
    handle = await startEffectServer({
      pingResult: true,
      onSubmit: async (command) => {
        const delivery =
          command.kind === "slash" ? command.input.headers.delivery : command.headers.delivery;
        if (delivery) submitted.set(delivery, command);
      },
    });
    const addr = handle.server.address();
    if (typeof addr !== "object" || !addr?.port) throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    for (const scenario of ["ping", "pull_request", "check_run"]) {
      const deliveryId = `cli-${scenario}`;
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "scripts/replay-webhook.mjs",
          "--url",
          baseUrl,
          "--secret",
          testCfg.webhook.secret,
          "--scenario",
          scenario,
          "--delivery",
          deliveryId,
          "--probe",
          "--json",
        ],
        { cwd: process.cwd() },
      );
      const report = JSON.parse(stdout) as {
        scenario: string;
        deliveryId: string;
        health: { status: number; body: string };
        ready: { status: number; body: string };
        webhook: { status: number; ok: boolean };
      };
      expect(report.scenario).toBe(scenario);
      expect(report.deliveryId).toBe(deliveryId);
      expect(report.health.status).toBe(200);
      expect(report.ready.status).toBe(200);
      expect(report.webhook.status).toBe(200);
      expect(report.webhook.ok).toBe(true);
    }

    const pingCmd = submitted.get("cli-ping");
    expect(pingCmd?.kind).toBe("ignored");

    const prCmd = submitted.get("cli-pull_request");
    expect(prCmd?.kind).toBe("pull_request");
    if (prCmd?.kind === "pull_request") {
      expect(prCmd.action).toBe("opened");
    }

    const ciCmd = submitted.get("cli-check_run");
    expect(ciCmd?.kind).toBe("ci_state");
    if (ciCmd?.kind === "ci_state") {
      expect(ciCmd.data.fact).toMatchObject({
        name: "ci/check",
        status: "completed",
        conclusion: "success",
      });
    }

    for (const [scenario, expectedCommand] of [
      ["slash-review", "review"],
      ["slash-ask", "ask"],
      ["slash-describe", "describe"],
    ] as const) {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["scripts/replay-webhook.mjs", "--scenario", scenario, "--dry-run", "--json"],
        { cwd: process.cwd() },
      );
      const dry = JSON.parse(stdout) as { event: string; deliveryId: string; payload: unknown };
      const parsed = parseGithubPayload(dry.event, dry.payload);
      const command = toIntakeCommand(
        testCfg,
        {
          event: dry.event,
          delivery: dry.deliveryId,
          rawBody: Buffer.from(JSON.stringify(dry.payload)),
        },
        parsed,
        { login: "pr-agent", userId: 999 },
      );
      expect(command.kind).toBe("slash");
      if (command.kind === "slash") {
        expect(command.input.command).toBe(expectedCommand);
      }
    }

    const badSig = await execFileAsync(
      process.execPath,
      [
        "scripts/replay-webhook.mjs",
        "--url",
        baseUrl,
        "--scenario",
        "ping",
        "--bad-signature",
        "--json",
      ],
      { cwd: process.cwd() },
    );
    const badReport = JSON.parse(badSig.stdout) as {
      signatureMode: string;
      webhook: { status: number; body: string };
    };
    expect(badReport.signatureMode).toBe("invalid");
    expect(badReport.webhook.status).toBe(401);
    expect(badReport.webhook.body).toBe("invalid signature");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-env-"));
    try {
      const quotedEnvFile = path.join(tmpDir, "quoted.env");
      const emptyEnvFile = path.join(tmpDir, "empty.env");
      fs.writeFileSync(quotedEnvFile, `export WEBHOOK_SECRET="${testCfg.webhook.secret}" # note\n`);
      fs.writeFileSync(emptyEnvFile, "PI_PROVIDER=openai\n");

      const envFileRun = await execFileAsync(
        process.execPath,
        [
          "scripts/replay-webhook.mjs",
          "--url",
          baseUrl,
          "--env-file",
          quotedEnvFile,
          "--scenario",
          "ping",
          "--json",
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, WEBHOOK_SECRET: "ambient-ignored-secret" },
        },
      );
      const envFileReport = JSON.parse(envFileRun.stdout) as { webhook: { status: number } };
      expect(envFileReport.webhook.status).toBe(200);

      await expect(
        execFileAsync(
          process.execPath,
          [
            "scripts/replay-webhook.mjs",
            "--url",
            baseUrl,
            "--env-file",
            emptyEnvFile,
            "--scenario",
            "ping",
            "--json",
          ],
          { cwd: process.cwd() },
        ),
      ).rejects.toThrow(/does not set WEBHOOK_SECRET/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    await stopEffectServer(handle);
    handle = await startEffectServer({
      cfg: makeTestConfig({ webhook: { secret: "local-dev-webhook-secret" } }),
    });
    const mockAddr = handle.server.address();
    if (typeof mockAddr !== "object" || !mockAddr?.port) throw new Error("no port");
    const mockEnvPrecedenceRun = await execFileAsync(
      process.execPath,
      [
        "scripts/replay-webhook.mjs",
        "--url",
        `http://127.0.0.1:${mockAddr.port}`,
        "--scenario",
        "ping",
        "--json",
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PR_AGENT_ENV_FILE: "",
          WEBHOOK_SECRET: "ambient-dot-env-secret",
        },
      },
    );
    const mockReport = JSON.parse(mockEnvPrecedenceRun.stdout) as { webhook: { status: number } };
    expect(mockReport.webhook.status).toBe(200);

    const cleanEnv = { ...process.env };
    delete cleanEnv.PORT;
    delete cleanEnv.PR_AGENT_URL;

    const [askOne, askTwo, askFixed, askWithEnvPort, askExplicitUrl] = await Promise.all([
      execFileAsync(
        process.execPath,
        ["scripts/replay-webhook.mjs", "--scenario", "slash-ask", "--dry-run", "--json"],
        { cwd: process.cwd(), env: cleanEnv },
      ),
      execFileAsync(
        process.execPath,
        ["scripts/replay-webhook.mjs", "--scenario", "slash-ask", "--dry-run", "--json"],
        { cwd: process.cwd(), env: cleanEnv },
      ),
      execFileAsync(
        process.execPath,
        [
          "scripts/replay-webhook.mjs",
          "--scenario",
          "slash-ask",
          "--comment-id",
          "777",
          "--dry-run",
          "--json",
        ],
        { cwd: process.cwd(), env: cleanEnv },
      ),
      execFileAsync(
        process.execPath,
        ["scripts/replay-webhook.mjs", "--scenario", "slash-ask", "--dry-run", "--json"],
        {
          cwd: process.cwd(),
          env: { ...cleanEnv, PORT: "3000", PR_AGENT_URL: "http://127.0.0.1:3999" },
        },
      ),
      execFileAsync(
        process.execPath,
        [
          "scripts/replay-webhook.mjs",
          "--url",
          "http://127.0.0.1:3999",
          "--scenario",
          "slash-ask",
          "--dry-run",
          "--json",
        ],
        { cwd: process.cwd(), env: cleanEnv },
      ),
    ]);
    const idOne = JSON.parse(askOne.stdout) as {
      target: string;
      payload: { comment: { id: number } };
    };
    const idTwo = JSON.parse(askTwo.stdout) as { payload: { comment: { id: number } } };
    const idFixed = JSON.parse(askFixed.stdout) as { payload: { comment: { id: number } } };
    const envPortRes = JSON.parse(askWithEnvPort.stdout) as { target: string };
    const explicitUrlRes = JSON.parse(askExplicitUrl.stdout) as { target: string };
    expect(idOne.target).toBe("http://127.0.0.1:7224");
    expect(envPortRes.target).toBe("http://127.0.0.1:7224");
    expect(explicitUrlRes.target).toBe("http://127.0.0.1:3999");
    expect(idOne.payload.comment.id).not.toBe(idTwo.payload.comment.id);
    expect(idFixed.payload.comment.id).toBe(777);
  });
});

describe("role-split secrets & config hardening", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  it("boots ROLE=web with ONLY WEBHOOK_SECRET and DATABASE_URL", async () => {
    process.env = {
      ROLE: "web",
      WEBHOOK_SECRET: "a".repeat(40),
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
    };

    const cfg = await loadConfig();

    expect(cfg.runtime.role).toBe("web");
    expect(cfg.webhook.secret).toBe("a".repeat(40));
    expect(cfg.github.appId).toBe("");
    expect(cfg.github.privateKey).toBe("");
    expect(cfg.models.providerKeys).toEqual({ openai: "", anthropic: "", google: "" });
    expect(cfg.security).toEqual({ strictRoleSecrets: false, gitSandboxMode: "auto" });
    expect(cfg.posthog.captureAiContent).toBe(false);
  });

  it("scrubs unused App key and LLM provider keys from process.env on ROLE=web when STRICT_ROLE_SECRETS=false", async () => {
    process.env = {
      ROLE: "web",
      WEBHOOK_SECRET: "s".repeat(40),
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      GITHUB_APP_ID: "42",
      GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
      OPENAI_API_KEY: "sk-openai-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      GOOGLE_GENERATIVE_AI_API_KEY: "AIza-secret",
      GEMINI_API_KEY: "AIza-gemini-secret",
    };

    const cfg = await loadConfig();

    expect(cfg.github.privateKey).toBe("");
    expect(cfg.models.providerKeys).toEqual({ openai: "", anthropic: "", google: "" });
    expect(process.env.GITHUB_APP_PRIVATE_KEY).toBeUndefined();
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(process.env.GOOGLE_GENERATIVE_AI_API_KEY).toBeUndefined();
    expect(process.env.GEMINI_API_KEY).toBeUndefined();
    expect(process.env.WEBHOOK_SECRET).toBe("s".repeat(40));
  });

  it("fails fast on ROLE=web with STRICT_ROLE_SECRETS=true when forbidden secrets are present", async () => {
    process.env = {
      ROLE: "web",
      STRICT_ROLE_SECRETS: "true",
      WEBHOOK_SECRET: "s".repeat(40),
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
    };

    await expect(loadConfig()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_enum");
      expect((error as AppError).context).toMatchObject({ reason: "forbidden_role_secret" });
      return true;
    });
  });

  it("boots ROLE=worker without WEBHOOK_SECRET and scrubs WEBHOOK_SECRET when non-strict", async () => {
    process.env = {
      ROLE: "worker",
      GITHUB_APP_ID: "42",
      GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      WEBHOOK_SECRET: "should-be-scrubbed",
      OPENAI_API_KEY: "sk-worker-key",
    };

    const cfg = await loadConfig();

    expect(cfg.runtime.role).toBe("worker");
    expect(cfg.github.appId).toBe("42");
    expect(cfg.github.privateKey).toContain("PRIVATE KEY");
    expect(cfg.webhook.secret).toBe("");
    expect(cfg.models.providerKeys.openai).toBe("sk-worker-key");
    expect(process.env.WEBHOOK_SECRET).toBeUndefined();
  });

  it("fails fast on ROLE=worker with STRICT_ROLE_SECRETS=true when WEBHOOK_SECRET is set", async () => {
    process.env = {
      ROLE: "worker",
      STRICT_ROLE_SECRETS: "true",
      GITHUB_APP_ID: "42",
      GITHUB_APP_PRIVATE_KEY: TEST_PRIVATE_KEY_PEM,
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      WEBHOOK_SECRET: "forbidden-on-worker",
    };

    await expect(loadConfig()).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("config.invalid_enum");
      expect((error as AppError).context).toMatchObject({ reason: "forbidden_role_secret" });
      return true;
    });
  });

  it("flags weak WEBHOOK_SECRET values shorter than 32 characters", () => {
    expect(isWeakWebhookSecret("short")).toBe(true);
    expect(isWeakWebhookSecret("a".repeat(31))).toBe(true);
    expect(isWeakWebhookSecret("a".repeat(32))).toBe(false);
    expect(isWeakWebhookSecret("")).toBe(false);
  });

  it("parses GIT_SANDBOX_MODE and POSTHOG_CAPTURE_AI_CONTENT strictly", async () => {
    process.env = {
      ROLE: "web",
      WEBHOOK_SECRET: "s".repeat(40),
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      GIT_SANDBOX_MODE: "strict",
      POSTHOG_CAPTURE_AI_CONTENT: "true",
    };
    const cfg = await loadConfig();
    expect(cfg.security?.gitSandboxMode).toBe("strict");
    expect(cfg.posthog.captureAiContent).toBe(true);

    process.env.GIT_SANDBOX_MODE = "invalid";
    await expect(loadConfig()).rejects.toMatchObject({ code: "config.invalid_enum" });
  });

  it("validates POSTHOG_HOST against non-http schemes and cloud metadata endpoints while allowing localhost/LAN", async () => {
    expect(checkOperatorEndpointUrl("https://us.i.posthog.com", "POSTHOG_HOST")).toEqual({
      ok: true,
      url: "https://us.i.posthog.com",
    });
    expect(checkOperatorEndpointUrl("http://127.0.0.1:8000", "POSTHOG_HOST")).toEqual({
      ok: true,
      url: "http://127.0.0.1:8000",
    });
    expect(checkOperatorEndpointUrl("http://192.168.1.50:8000", "POSTHOG_HOST")).toEqual({
      ok: true,
      url: "http://192.168.1.50:8000",
    });

    for (const blocked of [
      "http://169.254.169.254/latest/meta-data",
      "http://169.254.170.2/v2/credentials",
      "http://[fd00:ec2::254]/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1",
      "http://[::ffff:169.254.169.254]/",
    ]) {
      expect(checkOperatorEndpointUrl(blocked, "POSTHOG_HOST")).toMatchObject({
        ok: false,
        reason: "blocked_metadata_endpoint",
      });
    }

    for (const badScheme of ["file:///etc/passwd", "ftp://example.com", "gopher://127.0.0.1:70"]) {
      expect(checkOperatorEndpointUrl(badScheme, "POSTHOG_HOST")).toMatchObject({
        ok: false,
        reason: "invalid_endpoint_url",
      });
    }

    process.env = {
      ROLE: "web",
      WEBHOOK_SECRET: "s".repeat(40),
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      POSTHOG_HOST: "http://169.254.169.254",
    };
    await expect(loadConfig()).rejects.toMatchObject({
      code: "config.invalid_enum",
      context: { reason: "blocked_metadata_endpoint" },
    });
  });

  it("allows ROLE=web webhook intake to resolve bot identity from cached Postgres seam without GITHUB_APP_PRIVATE_KEY", async () => {
    initEvlog("error", { silent: true, suppressDrainWarning: true });
    const secret = "w".repeat(40);
    const cfg = makeTestConfig({
      runtime: { role: "web" },
      github: { appId: "42", privateKey: "" },
      webhook: { secret },
      features: { ask: "manual" },
    });
    const payload = {
      action: "created",
      installation: { id: 9 },
      repository: {
        id: 100,
        name: "repo",
        owner: { login: "acme" },
      },
      issue: {
        number: 7,
        pull_request: { url: "https://api.github.com/repos/acme/repo/pulls/7" },
      },
      comment: {
        id: 55,
        body: "@pr-agent-bot explain this diff",
        author_association: "OWNER",
        user: { id: 12, login: "alice", type: "User" },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const sig = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    const submitted: unknown[] = [];
    const getBotIdentity = vi.fn(async () => ({ userId: 999, login: "pr-agent-bot[bot]" }));

    const response = await processWebhookPostRequest({
      cfg,
      scheduler: {
        submit: async (command) => {
          submitted.push(command);
        },
        ping: async () => true,
      },
      request: {
        headers: {
          "x-hub-signature-256": sig,
          "x-github-event": "issue_comment",
          "x-github-delivery": "cached-bot-delivery-1",
          "content-type": "application/json",
        },
        rawBody,
      },
      intakeLog: createOperationLogger({
        method: "POST",
        path: "/webhooks",
        requestId: "cached-bot-delivery-1",
      }),
      getBotIdentity,
    });

    expect(response.status).toBe(200);
    expect(getBotIdentity).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveLength(1);
  });
});
