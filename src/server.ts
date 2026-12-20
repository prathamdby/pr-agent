import crypto from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { openAgentWorkScheduler, type AgentWorkScheduler } from "./agentWork/runtime.ts";
import type { WebhookHeaders } from "./agentWork/types.ts";
import { captureWebhookReceived } from "./analytics/workCompleted.ts";
import { errorCode, errorMessage } from "./errors/appError.ts";
import {
  createOperationLogger,
  emitOperationLogger,
  logError,
  logWarn,
  recordEvent,
  type RequestLogger,
} from "./evlog.ts";
import {
  type Config,
  GITHUB_WEBHOOK_RESPONSE_MARGIN_MS,
  WEBHOOK_LATENCY_WARN_RATIO,
} from "./settings/index.ts";
import { isRecord } from "./util/typeGuards.ts";
import { toIntakeCommand } from "./webhook/intakeCommand.ts";
import { WebhookParseError, parseGithubPayload } from "./webhook/parseGithubPayload.ts";
import { verifyGithubWebhookSignature } from "./webhook/parseGithubPayload.ts";

export type WebhookPostRequest = {
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
};

export type WebhookResponseLike = {
  status: number;
  body: string;
  contentType?: string;
};

export type HandleWebhookInput = {
  readonly cfg: Config;
  readonly scheduler: AgentWorkScheduler;
  readonly request: WebhookPostRequest;
  readonly intakeLog: RequestLogger;
};

type BodyReadResult =
  | { readonly kind: "ok"; readonly rawBody: Buffer }
  | { readonly kind: "too_large" };

const BODY_TOO_LARGE: BodyReadResult = { kind: "too_large" };

function singleHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v.join(", ") : v;
}

function parseContentLength(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function readNodeRawBody(req: IncomingMessage, maxBodyBytes: number): Promise<BodyReadResult> {
  const contentLength = parseContentLength(singleHeader(req.headers["content-length"]));
  if (contentLength !== undefined && contentLength > maxBodyBytes) {
    return Promise.resolve(BODY_TOO_LARGE);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    function cleanup() {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    }

    function settle(result: BodyReadResult) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    }

    function onData(chunk: Buffer | string) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBodyBytes) {
        req.destroy();
        settle(BODY_TOO_LARGE);
        return;
      }
      chunks.push(buffer);
    }

    function onEnd() {
      const [onlyChunk] = chunks;
      settle({
        kind: "ok",
        rawBody: chunks.length === 1 && onlyChunk ? onlyChunk : Buffer.concat(chunks, totalBytes),
      });
    }

    function onError(error: Error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
  });
}

function webhookDuplicateReason(
  context: Record<string, unknown>,
): "delivery_duplicate" | "body_duplicate" | undefined {
  const events = context.events;
  if (!Array.isArray(events)) return undefined;
  for (const entry of events) {
    if (!isRecord(entry) || entry.event !== "deduped_delivery") continue;
    const keyText = typeof entry.dedupeKey === "string" ? entry.dedupeKey : "";
    return keyText.startsWith("body:") ? "body_duplicate" : "delivery_duplicate";
  }
  return undefined;
}

function emitWebhookReceived(args: {
  readonly githubEvent: string;
  readonly delivery: string;
  readonly elapsedMs: number;
  readonly outcome: "accepted" | "duplicate" | "rejected";
  readonly reason?: string;
}): void {
  captureWebhookReceived({
    githubEvent: args.githubEvent,
    delivery: args.delivery,
    elapsedMs: args.elapsedMs,
    outcome: args.outcome,
    ...(args.reason != null ? { reason: args.reason } : {}),
  });
}

async function safeEmitOperationLogger(
  logger: RequestLogger,
  overrides: Record<string, unknown>,
  context: Record<string, unknown>,
): Promise<void> {
  try {
    await emitOperationLogger(logger, overrides);
  } catch (error) {
    const code = errorCode(error);
    logWarn("webhook_operation_log_emit_failed", {
      ...context,
      message: errorMessage(error),
      ...(code != null ? { errorCode: code } : {}),
    });
  }
}

async function rejectedResponse(
  input: HandleWebhookInput,
  githubEvent: string,
  logDelivery: string,
  startedAt: number,
  response: WebhookResponseLike,
  event: string,
  webhook: Record<string, unknown>,
  reason: string,
): Promise<WebhookResponseLike> {
  input.intakeLog.set({ webhook });
  await safeEmitOperationLogger(
    input.intakeLog,
    { event },
    { githubEvent, delivery: logDelivery, stage: "rejected" },
  );
  const recordedElapsed = webhook.elapsedMs;
  emitWebhookReceived({
    githubEvent,
    delivery: logDelivery,
    elapsedMs: typeof recordedElapsed === "number" ? recordedElapsed : Date.now() - startedAt,
    outcome: "rejected",
    reason,
  });
  return response;
}

type DispatchOutcome =
  | { readonly kind: "accepted" }
  | { readonly kind: "unprocessable" }
  | { readonly kind: "unavailable"; readonly reason: "failed" | "timeout" };

async function dispatchWithBudget(
  input: HandleWebhookInput,
  headers: WebhookHeaders,
  payload: Record<string, unknown>,
  githubEvent: string,
  logDelivery: string,
  responseBudgetMs: number,
): Promise<DispatchOutcome> {
  const event = headers.event ?? "";
  if (!headers.delivery) {
    recordEvent(input.intakeLog, "missing_delivery_id_using_body_hash", undefined, "warn");
  }

  let parsed;
  try {
    parsed = parseGithubPayload(event, payload);
  } catch (cause) {
    if (cause instanceof WebhookParseError) {
      recordEvent(
        input.intakeLog,
        "webhook_parse_error",
        { event, message: cause.message },
        "warn",
      );
      return { kind: "unprocessable" };
    }
    const code = errorCode(cause);
    recordEvent(
      input.intakeLog,
      "webhook_handler_error",
      {
        event,
        delivery: logDelivery,
        message: errorMessage(cause),
        ...(code != null ? { errorCode: code } : {}),
      },
      "error",
    );
    return { kind: "unavailable", reason: "failed" };
  }

  if (parsed.name === "ignored") recordEvent(input.intakeLog, "ignored_event", { event }, "debug");

  const dispatchStartedAt = Date.now();
  let submitPromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const runDispatch = async (): Promise<DispatchOutcome> => {
    let command = toIntakeCommand(input.cfg, headers, parsed);
    if (command.kind === "auth_required") {
      try {
        const { getAppBotIdentity } = await import("./github/appAuth.ts");
        const bot = await getAppBotIdentity(input.cfg);
        command = toIntakeCommand(input.cfg, headers, parsed, bot);
      } catch (cause) {
        const code = errorCode(cause);
        recordEvent(
          input.intakeLog,
          "webhook_handler_error",
          {
            event,
            delivery: logDelivery,
            message: errorMessage(cause),
            ...(code != null ? { errorCode: code } : {}),
          },
          "error",
        );
        return { kind: "unavailable", reason: "failed" };
      }
    }
    if (command.kind === "auth_required") {
      recordEvent(
        input.intakeLog,
        "webhook_handler_error",
        {
          event,
          delivery: logDelivery,
          errorCode: "auth_required_unresolved",
          message: "Bot identity did not resolve intake authorization",
        },
        "error",
      );
      return { kind: "unavailable", reason: "failed" };
    }
    submitPromise = input.scheduler.submit(command, input.intakeLog);
    try {
      await submitPromise;
      return { kind: "accepted" };
    } catch (cause) {
      const code = errorCode(cause);
      recordEvent(
        input.intakeLog,
        "webhook_handler_error",
        {
          event,
          delivery: logDelivery,
          message: errorMessage(cause),
          ...(code != null ? { errorCode: code } : {}),
        },
        "error",
      );
      return { kind: "unavailable", reason: "failed" };
    }
  };

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      resolve("timeout");
    }, responseBudgetMs);
    timer.unref();
  });

  try {
    const raced = await Promise.race([runDispatch(), timeoutPromise]);
    if (raced !== "timeout") return raced;
    if (submitPromise !== undefined) {
      try {
        await submitPromise;
        const elapsedMs = Date.now() - dispatchStartedAt;
        recordEvent(
          input.intakeLog,
          "webhook_submit_completed_after_budget",
          { event: githubEvent, delivery: logDelivery, elapsedMs, responseBudgetMs },
          "warn",
        );
        logWarn("webhook_submit_completed_after_budget", {
          event: githubEvent,
          delivery: logDelivery,
          elapsedMs,
          responseBudgetMs,
        });
        return { kind: "accepted" };
      } catch (cause) {
        const elapsedMs = Date.now() - dispatchStartedAt;
        const code = errorCode(cause);
        const fields = {
          event: githubEvent,
          delivery: logDelivery,
          elapsedMs,
          responseBudgetMs,
          message: errorMessage(cause),
          ...(code != null ? { errorCode: code } : {}),
        };
        recordEvent(input.intakeLog, "webhook_post_timeout_submit_failed", fields, "error");
        logError("webhook_post_timeout_submit_failed", fields, cause);
        return { kind: "unavailable", reason: "failed" };
      }
    }
    recordEvent(
      input.intakeLog,
      "webhook_timeout_budget_exceeded",
      {
        event: githubEvent,
        delivery: logDelivery,
        budgetMs: input.cfg.webhook.timeoutMs,
        responseBudgetMs,
      },
      "warn",
    );
    return { kind: "unavailable", reason: "timeout" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function processWebhookPostRequest(
  input: HandleWebhookInput,
): Promise<WebhookResponseLike> {
  const startedAt = Date.now();
  const delivery = input.request.headers["x-github-delivery"];
  const githubEvent = input.request.headers["x-github-event"] ?? "";
  const logDelivery = delivery ?? "(missing)";
  const responseBudgetMs = Math.max(
    1,
    input.cfg.webhook.timeoutMs - GITHUB_WEBHOOK_RESPONSE_MARGIN_MS,
  );
  input.intakeLog.set({
    github: { event: githubEvent, delivery: logDelivery },
    webhook: { method: "POST", path: "/webhooks" },
    runtime: "node",
  });

  try {
    const sig = input.request.headers["x-hub-signature-256"];
    if (!verifyGithubWebhookSignature(input.cfg.webhook.secret, input.request.rawBody, sig)) {
      recordEvent(input.intakeLog, "invalid_signature", undefined, "warn");
      return await rejectedResponse(
        input,
        githubEvent,
        logDelivery,
        startedAt,
        { status: 401, body: "invalid signature" },
        "invalid_signature",
        { status: 401, signatureInvalid: true },
        "invalid_signature",
      );
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(input.request.rawBody.toString("utf8"));
      if (!isRecord(parsed)) throw new Error("webhook payload must be an object");
      payload = parsed;
    } catch (cause) {
      const contentType = input.request.headers["content-type"];
      recordEvent(
        input.intakeLog,
        "invalid_json",
        {
          message:
            cause instanceof SyntaxError
              ? "Invalid JSON body"
              : "Webhook payload must be an object",
          bodyBytes: input.request.rawBody.byteLength,
          ...(contentType !== undefined ? { contentType } : {}),
        },
        "warn",
      );
      return await rejectedResponse(
        input,
        githubEvent,
        logDelivery,
        startedAt,
        { status: 400, body: "invalid json" },
        "invalid_json",
        { status: 400 },
        "invalid_json",
      );
    }

    const headers: WebhookHeaders = {
      ...(delivery === undefined ? {} : { delivery }),
      event: githubEvent,
      rawBody: input.request.rawBody,
    };
    const outcome = await dispatchWithBudget(
      input,
      headers,
      payload,
      githubEvent,
      logDelivery,
      responseBudgetMs,
    );
    if (outcome.kind === "unprocessable") {
      const elapsedMs = Date.now() - startedAt;
      return await rejectedResponse(
        input,
        githubEvent,
        logDelivery,
        startedAt,
        { status: 422, body: "unprocessable entity" },
        "webhook_parse_error",
        { status: 422, elapsedMs, parseError: true, responseBudgetMs },
        "parse_error",
      );
    }
    if (outcome.kind === "unavailable") {
      const elapsedMs = Date.now() - startedAt;
      const timedOut = outcome.reason === "timeout";
      return await rejectedResponse(
        input,
        githubEvent,
        logDelivery,
        startedAt,
        { status: 503, body: "service unavailable" },
        timedOut ? "webhook_timeout_budget_exceeded" : "webhook_handler_error",
        {
          status: 503,
          elapsedMs,
          handlerFailed: !timedOut,
          timeout: timedOut,
          responseBudgetMs,
        },
        timedOut ? "timeout" : "handler_failed",
      );
    }

    const elapsedMs = Date.now() - startedAt;
    const preHandleContext = input.intakeLog.getContext();
    const preHandleLastEvent = preHandleContext.lastEvent;
    const ignored =
      typeof preHandleLastEvent === "string" && preHandleLastEvent.startsWith("ignored")
        ? preHandleLastEvent
        : undefined;
    recordEvent(
      input.intakeLog,
      "webhook_handled",
      { event: githubEvent, delivery: logDelivery, ms: elapsedMs },
      "info",
    );
    const intakeContext = input.intakeLog.getContext();
    const duplicateReason = webhookDuplicateReason(intakeContext);
    if (duplicateReason != null) {
      emitWebhookReceived({
        githubEvent,
        delivery: logDelivery,
        elapsedMs,
        outcome: "duplicate",
        reason: duplicateReason,
      });
    } else {
      emitWebhookReceived({
        githubEvent,
        delivery: logDelivery,
        elapsedMs,
        outcome: "accepted",
        ...(ignored != null ? { reason: ignored } : {}),
      });
    }
    input.intakeLog.set({
      webhook: {
        status: 200,
        elapsedMs,
        budgetExceeded: elapsedMs > input.cfg.webhook.timeoutMs,
        budgetMs: input.cfg.webhook.timeoutMs,
        responseBudgetMs,
      },
    });
    const latencyWarnThresholdMs = Math.ceil(responseBudgetMs * WEBHOOK_LATENCY_WARN_RATIO);
    if (elapsedMs > input.cfg.webhook.timeoutMs) {
      const fields = {
        event: githubEvent,
        delivery: logDelivery,
        ms: elapsedMs,
        elapsedMs,
        budgetMs: input.cfg.webhook.timeoutMs,
        responseBudgetMs,
      };
      recordEvent(input.intakeLog, "webhook_timeout_budget_exceeded", fields, "warn");
      logWarn("webhook_timeout_budget_exceeded", fields);
    } else if (elapsedMs >= latencyWarnThresholdMs) {
      const fields = {
        event: githubEvent,
        delivery: logDelivery,
        elapsedMs,
        responseBudgetMs,
        utilizationPct: Math.round((elapsedMs / responseBudgetMs) * 100),
      };
      recordEvent(input.intakeLog, "webhook_intake_latency_high", fields, "warn");
      logWarn("webhook_intake_latency_high", fields);
    }
    void safeEmitOperationLogger(
      input.intakeLog,
      { event: "webhook_handled" },
      { githubEvent, delivery: logDelivery, stage: "handled" },
    );
    return { status: 200, body: "ok" };
  } finally {
    const finalContext = input.intakeLog.getContext();
    if (finalContext.emitted !== true) {
      const webhook: unknown = finalContext.webhook;
      if (!(isRecord(webhook) && webhook.status === 200)) {
        const lastEvent = finalContext.lastEvent;
        await safeEmitOperationLogger(
          input.intakeLog,
          { event: typeof lastEvent === "string" ? lastEvent : "webhook_request_aborted" },
          { githubEvent, delivery: logDelivery, stage: "finally" },
        );
      }
    }
  }
}

function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  contentType = "text/plain; charset=utf-8",
): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function createWebhookRequestListener(
  cfg: Config,
  scheduler: AgentWorkScheduler,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    void (async () => {
      const rawUrl = req.url ?? "/";
      const path = rawUrl.split("?")[0] ?? rawUrl;

      if (req.method === "GET" && path === "/health") {
        sendText(res, 200, "ok");
        return;
      }

      if (req.method === "GET" && path === "/ready") {
        const ready = await scheduler.ping();
        sendText(res, ready ? 200 : 503, ready ? "ready" : "not ready");
        return;
      }

      if (req.method !== "POST" || path !== "/webhooks") {
        sendText(res, 404, "");
        return;
      }

      const body = await readNodeRawBody(req, cfg.webhook.maxBodyBytes);
      if (body.kind === "too_large") {
        sendText(res, 413, "payload too large");
        return;
      }

      const intakeLog = createOperationLogger({
        method: req.method,
        path,
        requestId: singleHeader(req.headers["x-github-delivery"]) ?? crypto.randomUUID(),
        context: { role: "web" },
      });

      const result = await processWebhookPostRequest({
        cfg,
        scheduler,
        request: {
          headers: {
            "x-hub-signature-256": singleHeader(req.headers["x-hub-signature-256"]),
            "x-github-event": singleHeader(req.headers["x-github-event"]),
            "x-github-delivery": singleHeader(req.headers["x-github-delivery"]),
            "content-type": singleHeader(req.headers["content-type"]),
          },
          rawBody: body.rawBody,
        },
        intakeLog,
      });

      sendText(res, result.status, result.body, result.contentType);
    })().catch((error: unknown) => {
      const code = errorCode(error);
      logError(
        "webhook_http_listener_error",
        {
          method: req.method ?? "UNKNOWN",
          path: (req.url ?? "/").split("?")[0] ?? "/",
          delivery: singleHeader(req.headers["x-github-delivery"]) ?? "(missing)",
          event: singleHeader(req.headers["x-github-event"]) ?? "",
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
        },
        error,
      );
      sendText(res, 500, "internal server error");
    });
  };
}

export type WebhookServerHandle = {
  readonly server: Server;
  readonly close: () => Promise<void>;
};

export async function startWebhookServerWithScheduler(
  cfg: Config,
  scheduler: AgentWorkScheduler,
  serverFactory: () => Server = createServer,
): Promise<WebhookServerHandle> {
  const server = serverFactory();
  server.on("request", createWebhookRequestListener(cfg, scheduler));
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(cfg.runtime.port);
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

export async function startWebhookServer(cfg: Config): Promise<WebhookServerHandle> {
  const handle = await openAgentWorkScheduler(cfg);
  let serverHandle: WebhookServerHandle;
  try {
    serverHandle = await startWebhookServerWithScheduler(cfg, handle.scheduler);
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  return {
    server: serverHandle.server,
    close: async () => {
      await serverHandle.close().catch(() => undefined);
      await handle.close();
    },
  };
}
