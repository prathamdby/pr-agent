import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  console.error("Run this verifier through npm run verify.");
  process.exit(1);
}

if (process.env.DATABASE_URL && !process.argv.includes("--use-env")) {
  console.error(
    "Refusing: DATABASE_URL is set. Pass --use-env to run against it, or unset it for a disposable stack.",
  );
  process.exit(1);
}

const useEnvDatabase = Boolean(process.env.DATABASE_URL);
const runFullSuite = process.argv.includes("--full");
const DATABASE_URL_PATTERN = /\bpostgres(?:ql)?:\/\/[^\s"'`]+/gi;
let activeChild = null;

function redactSecrets(output) {
  return output.replace(DATABASE_URL_PATTERN, "postgres://[REDACTED]");
}

function runNpmStep(scriptName, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [npmCli, "run", scriptName], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
    child.on("error", (error) => {
      if (activeChild === child) activeChild = null;
      const combined = chunks.join("") || String(error);
      resolve({ scriptName, ok: false, output: redactSecrets(combined), error });
    });
    child.on("close", (code, signal) => {
      if (activeChild === child) activeChild = null;
      const output = redactSecrets(chunks.join(""));
      if (code === 0) {
        resolve({ scriptName, ok: true, output });
        return;
      }
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? 1}`;
      resolve({
        scriptName,
        ok: false,
        output,
        error: new Error(`npm run ${scriptName} failed (${reason})`),
      });
    });
  });
}

async function runVerification(databaseUrl, describeDatabase) {
  const started = new Date().toISOString();
  const steps = runFullSuite ? ["check", "test:integration", "build"] : ["test:integration"];
  const env = { ...process.env, DATABASE_URL: databaseUrl };
  const results = [];

  try {
    for (const step of steps) {
      const outcome = await runNpmStep(step, env);
      results.push(outcome);
      console.log(`=== npm run ${step}: ${outcome.ok ? "PASS" : "FAIL"} ===`);
      console.log(outcome.output.slice(-2000));
      if (!outcome.ok) {
        throw outcome.error;
      }
    }
  } finally {
    const stamp = started.replace(/[:.]/g, "-");
    const dir = path.join(ROOT, "verify-artifacts");
    fs.mkdirSync(dir, { recursive: true });
    const artifact = path.join(dir, `${stamp}.md`);
    const summary = results
      .map((entry) => `- \`npm run ${entry.scriptName}\`: ${entry.ok ? "PASS" : "FAIL"}`)
      .join("\n");
    const combinedOutput = results
      .map((entry) => `## npm run ${entry.scriptName}\n\n${entry.output.slice(-4000)}`)
      .join("\n\n");
    fs.writeFileSync(
      artifact,
      `# Verify ${started}\n\nDATABASE_URL: ${describeDatabase}\n\n${summary}\n\n\`\`\`\n${combinedOutput.slice(-8000)}\n\`\`\`\n`,
    );
    console.log(`Artifact: ${path.relative(ROOT, artifact)}`);
  }
}

function ensureDockerAvailable() {
  try {
    execFileSync("docker", ["info"], { encoding: "utf8", stdio: "pipe", timeout: 5_000 });
  } catch {
    console.error(
      "Docker daemon is not available for disposable Postgres. Start Docker, or set DATABASE_URL and pass --use-env.",
    );
    process.exit(1);
  }
}

if (useEnvDatabase) {
  await runVerification(process.env.DATABASE_URL, "provided via --use-env");
} else {
  ensureDockerAvailable();
  const name = `pr-agent-verify-${process.pid}`;
  let cleanedUp = false;
  const cleanupContainer = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      execFileSync("docker", ["rm", "-f", name], { encoding: "utf8", stdio: "pipe" });
    } catch {}
  };
  const onSignal = (signal) => {
    const child = activeChild;
    if (child && child.exitCode === null) {
      child.kill(signal);
    }
    cleanupContainer();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let mappedPort = "";
  try {
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--name",
        name,
        "-p",
        "127.0.0.1::5432",
        "-e",
        "POSTGRES_DB=pr_agent",
        "-e",
        "POSTGRES_USER=pr_agent",
        "-e",
        "POSTGRES_PASSWORD=pr_agent",
        "postgres:18.7-alpine",
      ],
      { encoding: "utf8" },
    );
    const portOut = execFileSync("docker", ["port", name, "5432"], { encoding: "utf8" });
    mappedPort = portOut.trim().split(":").pop() ?? "";
    if (!mappedPort) throw new Error("no mapped port from docker port");

    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        execFileSync("docker", ["exec", name, "pg_isready", "-U", "pr_agent", "-d", "pr_agent"], {
          encoding: "utf8",
          stdio: "pipe",
        });
        break;
      } catch {
        if (Date.now() > deadline) throw new Error("postgres never became ready");
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    const databaseUrl = `postgres://pr_agent:pr_agent@127.0.0.1:${mappedPort}/pr_agent`;
    await runVerification(databaseUrl, `disposable container ${name} (127.0.0.1:${mappedPort})`);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanupContainer();
  }
}
