"use strict";

const { createPrivateKey, generateKeyPairSync } = require("node:crypto");
const { spawn } = require("node:child_process");

function looksLikePem(value) {
  return value.includes("-----BEGIN ") && value.includes("PRIVATE KEY-----");
}

function tryNormalizePem(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1)
      : trimmed;
  let candidate = unquoted.replace(/\\n/g, "\n");
  if (!looksLikePem(candidate)) {
    const compact = unquoted.replace(/\s/g, "");
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0) {
      const decoded = Buffer.from(compact, "base64").toString("utf8").trim();
      if (looksLikePem(decoded)) {
        candidate = decoded.replace(/\\n/g, "\n");
      }
    }
  }
  try {
    createPrivateKey(candidate);
    return candidate;
  } catch {
    return null;
  }
}

const existingKey = tryNormalizePem(process.env.GITHUB_APP_PRIVATE_KEY);
if (existingKey !== null) {
  process.env.GITHUB_APP_PRIVATE_KEY = existingKey;
} else {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey.export({
    type: "pkcs1",
    format: "pem",
  });
}

if (!process.env.GITHUB_APP_ID) {
  process.env.GITHUB_APP_ID = "1";
}

if (!process.env.WEBHOOK_SECRET) {
  process.env.WEBHOOK_SECRET = "local-dev-webhook-secret";
}

const child = spawn(process.execPath, ["dist/index.js"], {
  stdio: "inherit",
  env: process.env,
});

function forward(signal) {
  if (!child.killed) {
    child.kill(signal);
  }
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    forward(signal);
  });
}

child.on("error", () => {
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
