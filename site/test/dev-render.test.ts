import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const siteDir = fileURLToPath(new URL("..", import.meta.url));

function chromiumPath(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/local/bin/chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const bundled = chromium.executablePath();
  if (fs.existsSync(bundled)) {
    return bundled;
  }
  throw new Error("No Chromium executable found for the dev render test");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForDevServer(url: string, output: () => string): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      const body = await response.text();
      if (response.status === 200 && body.includes('id="root"')) {
        return;
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Dev server did not become ready (${last}):\n${output()}`);
}

function stopProcess(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
}

describe("site dev server", () => {
  it("renders the header without console errors", async () => {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    let output = "";
    const dev = spawn(
      process.execPath,
      ["run", "dev", "--", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
      { cwd: siteDir, stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    dev.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    dev.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await waitForDevServer(`${origin}/`, () => output);
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        locale: "en-US",
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const failedRequests: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error") {
          consoleErrors.push(message.text());
        }
      });
      page.on("pageerror", (error) => {
        pageErrors.push(error.message);
      });
      page.on("requestfailed", (request) => {
        failedRequests.push(`${request.url()} ${request.failure()?.errorText ?? ""}`);
      });
      page.on("response", (response) => {
        if (response.status() >= 400) {
          failedRequests.push(`${response.status()} ${response.url()}`);
        }
      });
      await page.route("**/_vercel/insights/**", (route) => {
        if (route.request().url().endsWith("/script.js")) {
          return route.fulfill({
            status: 200,
            contentType: "application/javascript",
            body: "window.va = window.va || function () {};",
          });
        }
        return route.fulfill({ status: 204, body: "" });
      });
      try {
        await page.goto(`${origin}/`, { waitUntil: "commit", timeout: 30_000 });
        await page.waitForFunction(
          () => {
            const header = document.querySelector("header");
            const heading = document.querySelector("h1");
            const wrap = document.querySelector(".site-header");
            return (
              header !== null &&
              heading !== null &&
              wrap !== null &&
              getComputedStyle(wrap).position === "sticky"
            );
          },
          null,
          { timeout: 60_000 },
        );
        await page.waitForTimeout(400);
        const rendered = await page.evaluate(() => {
          const header = document.querySelector("header");
          const heading = document.querySelector("h1");
          const wrap = document.querySelector(".site-header");
          return {
            headerText: header?.textContent ?? "",
            headingText: heading?.textContent ?? "",
            rootChildren: document.getElementById("root")?.childElementCount ?? 0,
            headerWrapPosition: wrap ? getComputedStyle(wrap).position : "",
          };
        });
        expect(rendered.headerText).toContain("PR Agent");
        expect(rendered.headingText.length).toBeGreaterThan(0);
        expect(rendered.rootChildren).toBeGreaterThan(0);
        expect(rendered.headerWrapPosition).toBe("sticky");
        expect(pageErrors).toHaveLength(0);
        expect(consoleErrors).toHaveLength(0);
      } catch (error) {
        const detail = [
          `console errors: ${JSON.stringify(consoleErrors)}`,
          `page errors: ${JSON.stringify(pageErrors)}`,
          `failed requests: ${JSON.stringify(failedRequests)}`,
          `dev output: ${output.slice(-4000)}`,
        ].join("\n");
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${detail}`, {
          cause: error,
        });
      }
      await context.close();
    } finally {
      await browser?.close();
      stopProcess(dev.pid);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }, 120_000);
});
