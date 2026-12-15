import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_PORT = "7224";
const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;
const DEFAULT_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const REPLAY_SCENARIOS = [
  "ping",
  "pull_request",
  "slash-review",
  "slash-ask",
  "slash-describe",
  "slash-triage",
  "check_run",
];

export function signWebhookBody(secret, rawBody) {
  return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function loadWebhookSecretFromEnvFile(filePath) {
  const snapshot = { ...process.env };
  delete process.env.WEBHOOK_SECRET;
  try {
    process.loadEnvFile(filePath);
    return process.env.WEBHOOK_SECRET?.trim() ?? "";
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    Object.assign(process.env, snapshot);
  }
}

function requireWebhookSecretFromEnvFile(filePath, sourceLabel) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${sourceLabel} "${filePath}" does not exist.`);
  }
  const found = loadWebhookSecretFromEnvFile(filePath);
  if (found.length === 0) {
    throw new Error(`${sourceLabel} "${filePath}" does not set WEBHOOK_SECRET.`);
  }
  return found;
}

function isLoopbackUrl(rawUrl) {
  try {
    const { hostname } = new URL(rawUrl);
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
  } catch {
    return false;
  }
}

export function resolveWebhookSecret(options, env = process.env) {
  if (options.secret) return options.secret;
  if (options.envFile) {
    return requireWebhookSecretFromEnvFile(path.resolve(options.envFile), "--env-file");
  }
  if (env.PR_AGENT_ENV_FILE) {
    return requireWebhookSecretFromEnvFile(
      path.resolve(REPO_ROOT, env.PR_AGENT_ENV_FILE),
      "PR_AGENT_ENV_FILE",
    );
  }
  if (isLoopbackUrl(options.url ?? DEFAULT_URL)) {
    const mockEnvPath = path.join(REPO_ROOT, "dev", "mock.env");
    if (fs.existsSync(mockEnvPath)) {
      const found = loadWebhookSecretFromEnvFile(mockEnvPath);
      if (found.length > 0) return found;
    }
  }
  if (env.WEBHOOK_SECRET) return env.WEBHOOK_SECRET;
  const dotEnvPath = path.join(REPO_ROOT, ".env");
  if (fs.existsSync(dotEnvPath)) {
    const found = loadWebhookSecretFromEnvFile(dotEnvPath);
    if (found.length > 0) return found;
  }
  return "";
}

export function buildFixture(scenario, options = {}) {
  const owner = options.owner ?? "octo";
  const repo = options.repo ?? "demo";
  const pr = options.pr ?? 1;
  const sha = options.sha ?? DEFAULT_SHA;
  const installationId = options.installationId ?? 1001;
  const actorLogin = options.actorLogin ?? "octo-dev";
  const commentId = options.commentId ?? crypto.randomInt(1000, 1_000_000_000);
  const repository = { owner: { login: owner }, name: repo };
  const installation = { id: installationId };

  switch (scenario) {
    case "ping":
      return {
        event: "ping",
        payload: { zen: "Keep it logically awesome.", hook_id: 1, repository, installation },
      };
    case "pull_request":
      return {
        event: "pull_request",
        payload: {
          action: "opened",
          installation,
          repository,
          pull_request: {
            number: pr,
            author_association: "MEMBER",
            head: { sha, repo: { id: 100 } },
            base: { repo: { id: 100 } },
            merged: false,
            state: "open",
          },
        },
      };
    case "slash-review":
    case "slash-ask":
    case "slash-describe":
    case "slash-triage": {
      const defaultBodies = {
        "slash-review": "/review",
        "slash-ask": "/ask Summarize the main risk in this pull request",
        "slash-describe": "/describe",
        "slash-triage": "/triage",
      };
      return {
        event: "issue_comment",
        payload: {
          action: "created",
          installation,
          repository,
          issue: {
            number: pr,
            pull_request: { url: `https://api.github.com/repos/${owner}/${repo}/pulls/${pr}` },
          },
          comment: {
            id: commentId,
            user: { id: 42, login: actorLogin },
            author_association: "MEMBER",
            body: options.comment ?? defaultBodies[scenario],
          },
        },
      };
    }
    case "check_run":
      return {
        event: "check_run",
        payload: {
          action: "completed",
          installation,
          repository,
          check_run: {
            id: 5001,
            head_sha: sha,
            status: "completed",
            conclusion: "success",
            name: "ci/check",
            pull_requests: [{ number: pr, head: { sha } }],
          },
        },
      };
    default:
      throw new Error(
        `Unknown scenario "${scenario}". Valid scenarios: ${REPLAY_SCENARIOS.join(", ")}`,
      );
  }
}

async function fetchText(url, init = {}) {
  const startedAt = performance.now();
  const res = await fetch(url, init);
  const body = await res.text();
  return {
    status: res.status,
    ok: res.ok,
    elapsedMs: Math.round(performance.now() - startedAt),
    body,
  };
}

export async function replayWebhook(options) {
  const baseUrl = (options.url ?? DEFAULT_URL).replace(/\/+$/, "");
  const secret =
    options.badSignature || options.dryRun
      ? ""
      : resolveWebhookSecret({ ...options, url: baseUrl });
  if (secret.length === 0 && !options.badSignature && !options.dryRun) {
    throw new Error("Missing webhook secret. Pass --secret or set WEBHOOK_SECRET.");
  }

  let event;
  let payload;
  if (options.payloadPath) {
    if (!options.event) {
      throw new Error("--payload requires --event <github_event>.");
    }
    event = options.event;
    payload = JSON.parse(fs.readFileSync(path.resolve(options.payloadPath), "utf8"));
  } else {
    const fixture = buildFixture(options.scenario ?? "ping", options);
    event = options.event ?? fixture.event;
    payload = fixture.payload;
  }

  const deliveryId = options.deliveryId ?? crypto.randomUUID();
  const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
  const report = {
    target: baseUrl,
    scenario: options.payloadPath ? `file:${options.payloadPath}` : (options.scenario ?? "ping"),
    event,
    deliveryId,
    signatureMode: options.badSignature ? "invalid" : "valid",
  };

  if (options.dryRun) {
    report.dryRun = true;
    report.payload = payload;
    return report;
  }

  const signature = options.badSignature ? "sha256=deadbeef" : signWebhookBody(secret, rawBody);

  if (options.probe) {
    report.health = await fetchText(`${baseUrl}/health`);
    report.ready = await fetchText(`${baseUrl}/ready`);
  }

  report.webhook = await fetchText(`${baseUrl}/webhooks`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signature,
    },
    body: rawBody,
  });

  return report;
}

function parseIntArg(flag, raw) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} expects a positive integer, received "${raw}".`);
  }
  return value;
}

export function parseCliArgs(argv) {
  const options = {
    url: DEFAULT_URL,
    scenario: "ping",
    json: false,
    probe: false,
    badSignature: false,
    dryRun: false,
    list: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}.`);
      i += 1;
      return argv[i];
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--probe") options.probe = true;
    else if (arg === "--bad-signature") options.badSignature = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--url") options.url = next();
    else if (arg === "--secret") options.secret = next();
    else if (arg === "--env-file") options.envFile = next();
    else if (arg === "--scenario") options.scenario = next();
    else if (arg === "--event") options.event = next();
    else if (arg === "--payload") options.payloadPath = next();
    else if (arg === "--owner") options.owner = next();
    else if (arg === "--repo") options.repo = next();
    else if (arg === "--pr") options.pr = parseIntArg("--pr", next());
    else if (arg === "--sha") options.sha = next();
    else if (arg === "--installation")
      options.installationId = parseIntArg("--installation", next());
    else if (arg === "--comment") options.comment = next();
    else if (arg === "--comment-id") options.commentId = parseIntArg("--comment-id", next());
    else if (arg === "--delivery") options.deliveryId = next();
    else throw new Error(`Unknown flag "${arg}". Run with --help for usage.`);
  }
  return options;
}

function usage() {
  return [
    "Usage: npm run replay:webhook -- [options]",
    "",
    "Sign and replay a GitHub webhook fixture against a local pr-agent HTTP server.",
    "",
    "Options:",
    `  --scenario <name>      Built-in fixture (${REPLAY_SCENARIOS.join(", ")}) [default: ping]`,
    "  --payload <file.json>  Replay a custom JSON payload file (requires --event)",
    "  --event <name>         Override X-GitHub-Event header",
    `  --url <base-url>       Target server base URL [default: ${DEFAULT_URL}]`,
    "  --secret <secret>      Webhook signing secret (or --env-file / dev/mock.env / WEBHOOK_SECRET)",
    "  --env-file <path>      Explicit env file containing WEBHOOK_SECRET",
    "  --owner <login>        Repository owner [default: octo]",
    "  --repo <name>          Repository name [default: demo]",
    "  --pr <number>          Pull request number [default: 1]",
    "  --sha <hex>            Head commit SHA",
    "  --installation <id>    GitHub App installation id [default: 1001]",
    "  --comment <text>       Comment body for slash-* scenarios",
    "  --comment-id <id>      Explicit comment id (defaults to a fresh random id per run)",
    "  --delivery <id>        Explicit X-GitHub-Delivery id (reuse to test dedupe)",
    "  --bad-signature        Send an invalid X-Hub-Signature-256 (expect HTTP 401)",
    "  --dry-run              Build and print the fixture without sending HTTP",
    "  --probe                Also query GET /health and GET /ready",
    "  --json                 Emit structured JSON evidence report",
    "  --list                 List built-in scenarios",
    "  --help                 Show this help text",
  ].join("\n");
}

function formatTextReport(report) {
  const lines = [
    `target:    ${report.target}`,
    `scenario:  ${report.scenario}`,
    `event:     ${report.event}`,
    `delivery:  ${report.deliveryId}`,
    `signature: ${report.signatureMode}`,
  ];
  if (report.health) {
    lines.push(
      `health:    ${report.health.status} (${report.health.elapsedMs}ms) ${report.health.body}`,
    );
  }
  if (report.ready) {
    lines.push(
      `ready:     ${report.ready.status} (${report.ready.elapsedMs}ms) ${report.ready.body}`,
    );
  }
  if (report.dryRun) {
    lines.push(`dry-run:   payload ready (${JSON.stringify(report.payload).length} bytes)`);
    return lines.join("\n");
  }
  lines.push(
    `webhook:   ${report.webhook.status} (${report.webhook.elapsedMs}ms) ${report.webhook.body}`,
  );
  return lines.join("\n");
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  if (options.list) {
    console.log(REPLAY_SCENARIOS.join("\n"));
    return;
  }
  const report = await replayWebhook(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatTextReport(report));
  if (report.dryRun) return;
  const expectedRejected = options.badSignature && report.webhook.status === 401;
  if (!report.webhook.ok && !expectedRejected) {
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
