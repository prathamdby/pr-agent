import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import { chromiumPath } from "./chromium.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));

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

async function waitForDevServer(origin: string, output: () => string): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/`, { signal: AbortSignal.timeout(2_000) });
      const body = await response.text();
      if (response.status === 200 && body.includes('id="root"')) {
        break;
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (Date.now() >= deadline) {
    throw new Error(`Dev server did not become ready (${last}):\n${output()}`);
  }
  for (const pathname of ["/app/entry-client.tsx", "/virtual:stylex.css"]) {
    try {
      const response = await fetch(`${origin}${pathname}`, { signal: AbortSignal.timeout(60_000) });
      await response.arrayBuffer();
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Dev server could not transform ${pathname} (${reason}):\n${output()}`, {
        cause: error,
      });
    }
  }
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
      [
        "run",
        "dev",
        "--",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--strictPort",
        "--config",
        "test/vite.dev-test.config.ts",
      ],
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
      await waitForDevServer(origin, () => output);
      const llmsResponse = await fetch(`${origin}/llms.txt`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(llmsResponse.status).toBe(200);
      expect(await llmsResponse.text()).toBe(renderLlmsTxt());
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
      const pendingRequests = new Map<string, number>();
      let responseCount = 0;
      page.on("request", (request) => {
        pendingRequests.set(request.url(), Date.now());
      });
      page.on("requestfinished", (request) => {
        pendingRequests.delete(request.url());
      });
      page.on("console", (message) => {
        if (message.type() === "error") {
          consoleErrors.push(message.text());
        }
      });
      page.on("pageerror", (error) => {
        pageErrors.push(error.message);
      });
      page.on("requestfailed", (request) => {
        pendingRequests.delete(request.url());
        failedRequests.push(`${request.url()} ${request.failure()?.errorText ?? ""}`);
      });
      page.on("response", (response) => {
        responseCount += 1;
        if (response.status() >= 400) {
          failedRequests.push(`${response.status()} ${response.url()}`);
        }
      });
      let routeQueue = Promise.resolve();
      await page.route(`${origin}/**`, (route) => {
        const url = route.request().url();
        if (url.includes("/_vercel/insights/")) {
          if (url.endsWith("/script.js")) {
            return route.fulfill({
              status: 200,
              contentType: "application/javascript",
              body: "window.va = window.va || function () {};",
            });
          }
          return route.fulfill({ status: 204, body: "" });
        }
        const type = route.request().resourceType();
        if (type !== "script" && type !== "stylesheet") {
          return route.continue();
        }
        const request = routeQueue.then(async () => {
          const response = await route.fetch();
          await route.fulfill({ response });
        });
        routeQueue = request.catch(() => undefined);
        return request;
      });
      try {
        await page.bringToFront();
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
          { timeout: 60_000, polling: 100 },
        );
        await page.waitForTimeout(400);
        const rendered = await page.evaluate(() => {
          const header = document.querySelector("header");
          const heading = document.querySelector("h1");
          const wrap = document.querySelector(".site-header");
          const ldScript = document.querySelector('script[type="application/ld+json"]');
          let dateModified = "";
          if (ldScript?.textContent) {
            const parsed: unknown = JSON.parse(ldScript.textContent);
            if (typeof parsed === "object" && parsed !== null) {
              const graph: unknown = Reflect.get(parsed, "@graph");
              if (Array.isArray(graph)) {
                for (const node of graph) {
                  if (
                    typeof node === "object" &&
                    node !== null &&
                    Reflect.get(node, "@type") === "WebSite"
                  ) {
                    const value: unknown = Reflect.get(node, "dateModified");
                    if (typeof value === "string") {
                      dateModified = value;
                    }
                  }
                }
              }
            }
          }
          return {
            headerText: header?.textContent ?? "",
            headingText: heading?.textContent ?? "",
            rootChildren: document.getElementById("root")?.childElementCount ?? 0,
            headerWrapPosition: wrap ? getComputedStyle(wrap).position : "",
            dateModified,
          };
        });
        expect(rendered.headerText).toContain("PR Agent");
        expect(rendered.headingText.length).toBeGreaterThan(0);
        expect(rendered.rootChildren).toBeGreaterThan(0);
        expect(rendered.headerWrapPosition).toBe("sticky");
        expect(rendered.dateModified).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        expect(Number.isNaN(Date.parse(rendered.dateModified))).toBe(false);
        expect(pageErrors).toHaveLength(0);
        expect(consoleErrors).toHaveLength(0);
      } catch (error) {
        const state = await page
          .evaluate(() => ({
            url: location.href,
            readyState: document.readyState,
            html: document.documentElement.outerHTML.slice(0, 1200),
            header: document.querySelector("header") !== null,
            heading: document.querySelector("h1") !== null,
            wrap: document.querySelector(".site-header") !== null,
            wrapPosition: (() => {
              const wrap = document.querySelector(".site-header");
              return wrap ? getComputedStyle(wrap).position : "";
            })(),
          }))
          .catch((evaluateError: unknown) => ({
            evaluateError:
              evaluateError instanceof Error ? evaluateError.message : String(evaluateError),
          }));
        const pending = [...pendingRequests.entries()].map(
          ([url, startedAt]) => `${url} (${Date.now() - startedAt} ms)`,
        );
        let serverProbe = "none";
        const firstPending = pendingRequests.keys().next().value;
        if (firstPending) {
          try {
            const probe = await fetch(firstPending, { signal: AbortSignal.timeout(2000) });
            serverProbe = `HTTP ${probe.status} ${(await probe.arrayBuffer()).byteLength} B`;
          } catch (probeError) {
            serverProbe = probeError instanceof Error ? probeError.message : String(probeError);
          }
        }
        const detail = [
          `console errors: ${JSON.stringify(consoleErrors)}`,
          `page errors: ${JSON.stringify(pageErrors)}`,
          `failed requests: ${JSON.stringify(failedRequests)}`,
          `responses: ${responseCount}`,
          `pending requests: ${JSON.stringify(pending)}`,
          `server probe: ${serverProbe}`,
          `page state: ${JSON.stringify(state)}`,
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
