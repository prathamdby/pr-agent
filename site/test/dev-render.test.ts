import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { renderLlmsTxt } from "../lib/llmsKnowledge.ts";
import { renderHomeMarkdown } from "../lib/pageMarkdown.ts";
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

describe("site preview server", () => {
  it("serves the built landing page at /", async () => {
    const port = await freePort();
    const preview = spawn(
      process.execPath,
      ["run", "preview", "--", "--port", String(port), "--strictPort"],
      { cwd: siteDir, stdio: "ignore", detached: true },
    );
    try {
      const deadline = Date.now() + 60_000;
      let response: Response | undefined;
      while (response === undefined && Date.now() < deadline) {
        response = await fetch(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(2_000),
        }).catch(() => undefined);
        if (response === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      expect(response?.status).toBe(200);
      expect(await response?.text()).toContain("<h1");
    } finally {
      stopProcess(preview.pid);
    }
  }, 90_000);
});

describe("site dev server", () => {
  it("renders SSR HTML, hydrates cleanly, and matches production route parity", async () => {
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

      // HTML SSR response for / carries dev no-store and discovery headers
      const homeHtmlRes = await fetch(`${origin}/`, {
        headers: { Accept: "text/html", "If-None-Match": '"stale-dev-etag"' },
        signal: AbortSignal.timeout(5_000),
      });
      expect(homeHtmlRes.status).toBe(200);
      expect(homeHtmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(homeHtmlRes.headers.get("cache-control")).toBe("no-store");
      expect(homeHtmlRes.headers.get("vary")).toContain("Accept");
      expect(homeHtmlRes.headers.get("link")).toContain('rel="alternate"');
      const homeHtml = await homeHtmlRes.text();
      expect(homeHtml).toContain('<html lang="en" class="scroll-root">');
      expect(homeHtml).toContain("<h1");

      // Content negotiation for / returns Markdown twin
      const homeMdRes = await fetch(`${origin}/`, {
        headers: { Accept: "text/markdown" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(homeMdRes.status).toBe(200);
      expect(homeMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(await homeMdRes.text()).toBe(renderHomeMarkdown());

      // Machine-readable documents
      const llmsResponse = await fetch(`${origin}/llms.txt`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(llmsResponse.status).toBe(200);
      expect(llmsResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await llmsResponse.text()).toBe(renderLlmsTxt());

      for (const [pathname, expectedType] of [
        ["/index.md", "text/markdown; charset=utf-8"],
        ["/robots.txt", "text/plain; charset=utf-8"],
        ["/sitemap.xml", "application/xml; charset=utf-8"],
        ["/openapi.json", "application/json"],
        ["/site.webmanifest", "application/manifest+json; charset=utf-8"],
        [
          "/.well-known/api-catalog",
          'application/linkset+json; charset=utf-8; profile="https://www.rfc-editor.org/info/rfc9727"',
        ],
        ["/.well-known/ai-catalog.json", "application/json; charset=utf-8"],
        ["/.well-known/mcp/server-card.json", "application/json; charset=utf-8"],
        ["/.well-known/agent-skills/index.json", "application/json; charset=utf-8"],
      ] as const) {
        const res = await fetch(`${origin}${pathname}`, { signal: AbortSignal.timeout(5_000) });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe(expectedType);
      }

      // MCP POST JSON-RPC and HEAD/GET 405 enforcement
      const mcpInit = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(mcpInit.status).toBe(200);
      expect(mcpInit.headers.get("content-type")).toBe("application/json; charset=utf-8");
      const mcpPayload: unknown = await mcpInit.json();
      expect(typeof mcpPayload === "object" && mcpPayload !== null && "result" in mcpPayload).toBe(
        true,
      );

      const mcpHead = await fetch(`${origin}/mcp`, {
        method: "HEAD",
        signal: AbortSignal.timeout(5_000),
      });
      expect(mcpHead.status).toBe(405);
      expect(mcpHead.headers.get("allow")).toBe("POST");
      expect(await mcpHead.text()).toBe("");

      // Unsupported method on GET-only route -> 405 with Allow + no-store
      const postLlms = await fetch(`${origin}/llms.txt`, {
        method: "POST",
        body: "ignored",
        signal: AbortSignal.timeout(5_000),
      });
      expect(postLlms.status).toBe(405);
      expect(postLlms.headers.get("allow")).toBe("GET, HEAD");
      expect(postLlms.headers.get("cache-control")).toBe("no-store");

      // Direct /api/* requests return 404 recovery instead of exposing source handlers
      const directApi = await fetch(`${origin}/api/home`, {
        headers: { Accept: "text/markdown" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(directApi.status).toBe(404);
      expect(directApi.headers.get("content-type")).toBe("text/markdown; charset=utf-8");

      // Real HTTP 404 for unknown routes in HTML and Markdown
      const missingHtmlRes = await fetch(`${origin}/missing-in-dev`, {
        headers: { Accept: "text/html" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(missingHtmlRes.status).toBe(404);
      expect(missingHtmlRes.headers.get("cache-control")).toBe("no-store");
      const missingHtml = await missingHtmlRes.text();
      expect(missingHtml).toContain('content="noindex, follow"');

      const missingMdRes = await fetch(`${origin}/missing-in-dev`, {
        headers: { Accept: "text/markdown" },
        signal: AbortSignal.timeout(5_000),
      });
      expect(missingMdRes.status).toBe(404);
      expect(missingMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(await missingMdRes.text()).toContain("/missing-in-dev");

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
        if (message.type() !== "error") {
          return;
        }
        if (message.location().url.endsWith("/missing-in-dev") && message.text().includes("404")) {
          return;
        }
        consoleErrors.push(message.text());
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
        if (response.status() >= 400 && !response.url().endsWith("/missing-in-dev")) {
          failedRequests.push(`${response.status()} ${response.url()}`);
        }
      });
      const islandsGate = Promise.withResolvers<void>();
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
        if (url.includes("/components/use-cases.tsx") || url.includes("/components/faq.tsx")) {
          return islandsGate.promise.then(async () => {
            const response = await route.fetch();
            await route.fulfill({ response });
          });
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
        await page.goto(`${origin}/`, { waitUntil: "load", timeout: 60_000 });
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
        // Mutate SSR native controls before below-the-fold islands mount in DEV, then verify
        // ClientIsland actually replaces the DOM and preserves both radio and <details> state.
        const ssrPrepared = await page.evaluate(() => {
          const triageRadio = document.querySelector<HTMLInputElement>("#use-cases-radio-triage");
          const faqDetail =
            document.querySelectorAll<HTMLDetailsElement>("#faq details.disclosure")[1];
          if (triageRadio === null || faqDetail === undefined) {
            return false;
          }
          triageRadio.checked = true;
          faqDetail.open = true;
          Reflect.set(window, "__ssrTriageRadio", triageRadio);
          Reflect.set(window, "__ssrFaqDetail", faqDetail);
          return true;
        });
        expect(ssrPrepared).toBe(true);

        await page.waitForFunction(
          () =>
            document.querySelector("#examples")?.getAttribute("data-section-chunk") === "examples",
          undefined,
          { timeout: 30_000 },
        );
        await page.evaluate(() => {
          document.querySelector("#examples")?.scrollIntoView({ block: "center" });
        });
        islandsGate.resolve();
        await page.waitForFunction(
          () => {
            const current = document.querySelector<HTMLInputElement>("#use-cases-radio-triage");
            return current !== null && current !== Reflect.get(window, "__ssrTriageRadio");
          },
          undefined,
          { timeout: 30_000 },
        );
        await page.evaluate(() => {
          document.querySelector("#faq")?.scrollIntoView({ block: "center" });
        });
        await page.waitForFunction(
          () => {
            const current =
              document.querySelectorAll<HTMLDetailsElement>("#faq details.disclosure")[1] ?? null;
            return current !== null && current !== Reflect.get(window, "__ssrFaqDetail");
          },
          undefined,
          { timeout: 30_000 },
        );
        const preservedAcrossMount = await page.evaluate(() => ({
          triageChecked:
            document.querySelector<HTMLInputElement>("#use-cases-radio-triage")?.checked ?? false,
          faqOpen:
            document.querySelectorAll<HTMLDetailsElement>("#faq details.disclosure")[1]?.open ??
            false,
        }));
        expect(preservedAcrossMount).toEqual({ triageChecked: true, faqOpen: true });

        // Exercise scroll-bar-manager element registration, duplicate no-op guard, and cleanup.
        const scrollHelpers = await page.evaluate(async (modulePath: string) => {
          const loaded: unknown = await import(modulePath);
          if (typeof loaded !== "object" || loaded === null) {
            throw new Error("scroll-bar-manager module did not load");
          }
          const register = Reflect.get(loaded, "registerScrollAreaElement");
          const cleanupIn = Reflect.get(loaded, "cleanupScrollAreasIn");
          const enhance = Reflect.get(loaded, "enhanceScrollAreas");
          if (
            typeof register !== "function" ||
            typeof cleanupIn !== "function" ||
            typeof enhance !== "function"
          ) {
            throw new Error("Missing scroll-bar-manager exports");
          }
          const registerScrollAreaElement = (container: HTMLElement): (() => void) => {
            const result: unknown = register(container);
            return typeof result === "function" ? () => void result() : () => {};
          };
          const cleanupScrollAreasIn = (root: ParentNode) => {
            cleanupIn(root);
          };
          const enhanceScrollAreas = (root: ParentNode): (() => void) => {
            const result: unknown = enhance(root);
            return typeof result === "function" ? () => void result() : () => {};
          };

          const incomplete = document.createElement("div");
          incomplete.dataset.scrollArea = "x";
          const noopIncomplete = registerScrollAreaElement(incomplete);
          noopIncomplete();

          const host = document.createElement("div");
          host.style.position = "fixed";
          host.style.top = "0";
          host.style.left = "0";
          host.style.width = "160px";
          const area = document.createElement("div");
          area.dataset.scrollArea = "x";
          const viewport = document.createElement("div");
          viewport.className = "scroll-area-viewport";
          viewport.style.width = "160px";
          viewport.style.overflowX = "auto";
          const wide = document.createElement("div");
          wide.style.width = "640px";
          wide.style.height = "20px";
          viewport.append(wide);
          const bar = document.createElement("div");
          bar.className = "scroll-bar";
          bar.style.width = "160px";
          bar.style.height = "6px";
          const thumb = document.createElement("div");
          thumb.className = "scroll-bar-thumb";
          bar.append(thumb);
          area.append(viewport, bar);
          host.append(area);
          document.body.append(host);

          const cleanupFirst = registerScrollAreaElement(area);
          const cleanupDuplicate = registerScrollAreaElement(area);
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
          );
          const widthAfterRegister = thumb.getBoundingClientRect().width;
          // Duplicate registration returns a no-op cleanup and must not tear down the active entry.
          cleanupDuplicate();
          viewport.scrollLeft = 100;
          viewport.dispatchEvent(new Event("scroll"));
          await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
          const activeAfterDuplicateCleanup = thumb.getBoundingClientRect().width > 0;

          cleanupScrollAreasIn(host);
          const cleanupEnhanced = enhanceScrollAreas(host);
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
          );
          const widthAfterReenhance = thumb.getBoundingClientRect().width;
          cleanupEnhanced();
          cleanupFirst();
          host.remove();
          return {
            widthAfterRegister,
            activeAfterDuplicateCleanup,
            widthAfterReenhance,
          };
        }, "/lib/scroll-bar-manager.ts");
        expect(scrollHelpers.widthAfterRegister).toBeGreaterThan(0);
        expect(scrollHelpers.activeAfterDuplicateCleanup).toBe(true);
        expect(scrollHelpers.widthAfterReenhance).toBeGreaterThan(0);

        await page.waitForLoadState("networkidle");
        expect(pageErrors).toHaveLength(0);
        expect(consoleErrors).toHaveLength(0);
        expect(failedRequests).toHaveLength(0);

        // Hydrate real 404 route in browser without errors
        const notFoundNav = await page.goto(`${origin}/missing-in-dev`, {
          waitUntil: "networkidle",
          timeout: 60_000,
        });
        expect(notFoundNav?.status()).toBe(404);
        const notFoundRobots = await page.locator('meta[name="robots"]').getAttribute("content");
        expect(notFoundRobots).toBe("noindex, follow");
        expect(pageErrors).toHaveLength(0);
        expect(consoleErrors).toHaveLength(0);
        expect(failedRequests).toHaveLength(0);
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
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    } finally {
      await browser?.close();
      stopProcess(dev.pid);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }, 120_000);
});
