import { spawn } from "node:child_process";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function runStep(step) {
  return new Promise((resolve) => {
    const child = spawn(npm, ["run", step], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const forward = (stream, target) => {
      let buffer = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          target.write(`[${step}] ${buffer.slice(0, newline)}\n`);
          buffer = buffer.slice(newline + 1);
        }
      });
      stream.on("end", () => {
        if (buffer.length > 0) target.write(`[${step}] ${buffer}\n`);
      });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    child.on("error", (error) => {
      process.stderr.write(`[${step}] ${error.message}\n`);
      resolve({ step, code: 1 });
    });
    child.on("close", (code, signal) => resolve({ step, code: code ?? (signal ? 1 : 0) }));
  });
}

const guards = runStep("check:guards");
const preflight = await Promise.all([
  guards,
  guards.then(() => runStep("check:code")),
  runStep("check:prod-deps"),
  runStep("fuzz:ci"),
]);
const failed = preflight.filter((result) => result.code !== 0);
if (failed.length > 0) {
  for (const result of failed) process.stderr.write(`[${result.step}] exited ${result.code}\n`);
  process.exit(1);
}

if (process.env.CHECK_BACKEND_SKIP_TEST !== "1") {
  const test = await runStep("test");
  if (test.code !== 0) process.exit(test.code);
}

const build = await runStep("build");
if (build.code !== 0) process.exit(build.code);
