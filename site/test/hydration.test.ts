import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright-core";
import { chromiumPath } from "./chromium.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, "dist");

function extractWebsiteDateModified(rawJson: string): string | null {
  const parsed: unknown = JSON.parse(rawJson);
  if (typeof parsed !== "object" || parsed === null || !("@graph" in parsed)) {
    return null;
  }
  const graph: unknown = Reflect.get(parsed, "@graph");
  if (!Array.isArray(graph)) {
    return null;
  }
  for (const node of graph) {
    if (typeof node === "object" && node !== null && Reflect.get(node, "@type") === "WebSite") {
      const value: unknown = Reflect.get(node, "dateModified");
      return typeof value === "string" ? value : null;
    }
  }
  return null;
}
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function serverPort(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Static test server has no TCP port");
  }
  return address.port;
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = decodeURIComponent(url.pathname);
  const file = path.normalize(path.join(distDir, pathname === "/" ? "index.html" : pathname));
  let status = 200;
  let target = file;
  if (!file.startsWith(distDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    status = 404;
    target = path.join(distDir, "404.html");
  }
  const contentType = MIME[path.extname(target)] ?? "application/octet-stream";
  const body = fs.readFileSync(target);
  res.writeHead(status, { "content-type": contentType, "content-length": String(body.length) });
  res.end(body);
}

async function startStaticServer(): Promise<{ server: http.Server; origin: string }> {
  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, origin: `http://127.0.0.1:${serverPort(server)}` };
}

async function setTheme(page: Page, expected: "dark" | "light"): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await page.evaluate((target) => {
      const now = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
      if (now === target) {
        return now;
      }
      const label = target === "dark" ? /Dark theme/i : /Light theme/i;
      const button = [...document.querySelectorAll("button")].find(
        (candidate) =>
          label.test(candidate.getAttribute("aria-label") ?? "") &&
          candidate.getClientRects().length > 0,
      );
      button?.click();
      return now;
    }, expected);
    if (current === expected) {
      return;
    }
    await page.waitForTimeout(150);
  }
  throw new Error(`Theme did not become ${expected}`);
}

describe("prerendered hydration", () => {
  it("hydrates the landing page and keeps the 404 head metadata in sync", async () => {
    const { server, origin } = await startStaticServer();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-US",
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (message) => {
        if (message.type() !== "error") {
          return;
        }
        const url = message.location().url;
        if (url === `${origin}/missing-route` && message.text().includes("status of 404")) {
          return;
        }
        consoleErrors.push(`${message.text()} [${url}]`);
      });
      page.on("pageerror", (error) => {
        pageErrors.push(error.message);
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

      const prerenderedHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
      const prerenderedLd = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(
        prerenderedHtml,
      );
      const prerenderedDateModified = extractWebsiteDateModified(prerenderedLd?.[1] ?? "{}");
      expect(prerenderedDateModified).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const readClientDateModified = async () => {
        const raw = await page.evaluate(
          () => document.querySelector('script[type="application/ld+json"]')?.textContent ?? "{}",
        );
        return extractWebsiteDateModified(raw);
      };

      await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      const homeCanonical = await page.evaluate(
        () => document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
      );
      expect(homeCanonical).toBeTruthy();
      expect(await readClientDateModified()).toBe(prerenderedDateModified);
      await setTheme(page, "dark");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
      await setTheme(page, "light");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");

      const response = await page.goto(`${origin}/missing-route`, {
        waitUntil: "load",
        timeout: 30_000,
      });
      expect(response?.status()).toBe(404);
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      await setTheme(page, "dark");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
      await setTheme(page, "light");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
      const notFound = await page.evaluate(() => ({
        robots: document.querySelector('meta[name="robots"]')?.getAttribute("content") ?? null,
        canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
        ogUrl: document.querySelector('meta[property="og:url"]')?.getAttribute("content") ?? null,
      }));
      expect(notFound.robots).toBe("noindex, follow");
      expect(notFound.canonical).toBeNull();
      expect(notFound.ogUrl).toBeNull();

      await page.getByRole("link", { name: "Go to the landing page" }).click();
      await page.waitForURL(`${origin}/`, { timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      const restoredCanonical = await page.evaluate(
        () => document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
      );
      expect(restoredCanonical).toBe(homeCanonical);
      expect(await readClientDateModified()).toBe(prerenderedDateModified);
      expect(pageErrors).toHaveLength(0);
      expect(consoleErrors).toHaveLength(0);
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);

  it("runs native radio tabs and disclosures with JavaScript disabled", async () => {
    const { server, origin } = await startStaticServer();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-US",
        javaScriptEnabled: false,
      });
      const page = await context.newPage();
      await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 });
      await page.locator('label[for="use-cases-radio-describe"]').click();
      const tabState = await page.evaluate(() => ({
        checked: document.querySelector<HTMLInputElement>("#use-cases-radio-describe")?.checked,
        describeDisplay: getComputedStyle(
          document.querySelector<HTMLElement>("#use-cases-panel-describe")!,
        ).display,
        reviewDisplay: getComputedStyle(
          document.querySelector<HTMLElement>("#use-cases-panel-review")!,
        ).display,
      }));
      expect(tabState).toEqual({
        checked: true,
        describeDisplay: "grid",
        reviewDisplay: "none",
      });

      const summary = page.locator("#faq details.disclosure summary").nth(1);
      await summary.click();
      const faqOpen = await page.evaluate(
        () => document.querySelectorAll<HTMLDetailsElement>("#faq details.disclosure")[1]?.open,
      );
      expect(faqOpen).toBe(true);
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it("handles native controls, copy reset, tab keys, truncation tooltips, scrollbars, and analytics on interaction", async () => {
    const { server, origin } = await startStaticServer();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-US",
        isMobile: true,
        hasTouch: true,
      });
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const page = await context.newPage();
      const errors: string[] = [];
      const analyticsRequests: string[] = [];
      const exampleChunkRequests: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("request", (request) => {
        const url = request.url();
        if (/\/assets\/analytics-[^/]+\.js$/.test(url)) analyticsRequests.push(url);
        if (/\/assets\/use-cases-[^/]+\.js$/.test(url)) exampleChunkRequests.push(url);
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
      await page.route("**/assets/use-cases-*.js", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 800));
        await route.continue();
      });

      await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      expect(analyticsRequests).toHaveLength(0);
      const analyticsRequest = page.waitForRequest(
        (request) => /\/assets\/analytics-[^/]+\.js$/.test(request.url()),
        { timeout: 10_000 },
      );
      await page.evaluate(() => {
        document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      });
      await analyticsRequest;
      await setTheme(page, "dark");
      expect(exampleChunkRequests).toHaveLength(0);

      const chunkResponse = page.waitForResponse(
        (response) => /\/assets\/use-cases-[^/]+\.js$/.test(response.url()),
        { timeout: 10_000 },
      );
      const immediate = await page.evaluate(async () => {
        const label = document.querySelector<HTMLLabelElement>(
          'label[for="use-cases-radio-triage"]',
        );
        if (label === null) {
          throw new Error("Missing triage tab label");
        }
        label.scrollIntoView({ block: "center" });
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
        );
        label.click();
        const radio = document.querySelector<HTMLInputElement>("#use-cases-radio-triage");
        const panel = document.querySelector<HTMLElement>("#use-cases-panel-triage");
        return {
          checked: radio?.checked ?? false,
          display: panel ? getComputedStyle(panel).display : "",
        };
      });
      expect(immediate).toEqual({ checked: true, display: "grid" });

      await chunkResponse;
      await page.waitForTimeout(100);
      const afterMount = await page.evaluate(() => ({
        checked:
          document.querySelector<HTMLInputElement>("#use-cases-radio-triage")?.checked ?? false,
        display: getComputedStyle(document.querySelector<HTMLElement>("#use-cases-panel-triage")!)
          .display,
      }));
      expect(afterMount).toEqual({ checked: true, display: "grid" });
      expect(exampleChunkRequests).toHaveLength(1);

      await page.locator('label[for="use-cases-radio-describe"]').click();
      const pointerMotion = await page.evaluate(
        () => document.querySelector<HTMLElement>(".tabs-shell")?.dataset.panelMotion ?? null,
      );
      expect(pointerMotion).toBe("pointer");

      await page.locator("#use-cases-radio-review").focus();
      await page.keyboard.press("End");
      const afterEnd = await page.evaluate(() => ({
        motion: document.querySelector<HTMLElement>(".tabs-shell")?.dataset.panelMotion ?? null,
        activeId: document.activeElement?.id ?? "",
        triageChecked:
          document.querySelector<HTMLInputElement>("#use-cases-radio-triage")?.checked ?? false,
        triageDisplay: getComputedStyle(
          document.querySelector<HTMLElement>("#use-cases-panel-triage")!,
        ).display,
      }));
      expect(afterEnd).toEqual({
        motion: null,
        activeId: "use-cases-radio-triage",
        triageChecked: true,
        triageDisplay: "grid",
      });

      await page.keyboard.press("Home");
      const afterHome = await page.evaluate(() => ({
        motion: document.querySelector<HTMLElement>(".tabs-shell")?.dataset.panelMotion ?? null,
        activeId: document.activeElement?.id ?? "",
        reviewChecked:
          document.querySelector<HTMLInputElement>("#use-cases-radio-review")?.checked ?? false,
        reviewDisplay: getComputedStyle(
          document.querySelector<HTMLElement>("#use-cases-panel-review")!,
        ).display,
      }));
      expect(afterHome).toEqual({
        motion: null,
        activeId: "use-cases-radio-review",
        reviewChecked: true,
        reviewDisplay: "grid",
      });

      const truncatedResult = await page.evaluate(() => {
        const nodes = [...document.querySelectorAll<HTMLElement>("[data-truncated-text]")];
        const clipped = nodes.find((node) => node.scrollWidth > node.clientWidth) ?? null;
        const unclipped = nodes.find((node) => node.scrollWidth <= node.clientWidth) ?? null;
        if (clipped === null || unclipped === null) {
          return {
            foundClipped: clipped !== null,
            foundUnclipped: unclipped !== null,
          };
        }
        const expectedTitle = (clipped.textContent ?? "").replace(/\s+/g, " ").trim();
        clipped.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        const onPointerOver = clipped.getAttribute("title");
        clipped.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
        const onPointerOut = clipped.getAttribute("title");
        clipped.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        const onFocusIn = clipped.getAttribute("title");
        clipped.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        const onFocusOut = clipped.getAttribute("title");
        unclipped.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        const unclippedTitle = unclipped.getAttribute("title");
        return {
          foundClipped: true,
          foundUnclipped: true,
          expectedTitle,
          onPointerOver,
          onPointerOut,
          onFocusIn,
          onFocusOut,
          unclippedTitle,
        };
      });
      expect(truncatedResult.foundClipped).toBe(true);
      expect(truncatedResult.foundUnclipped).toBe(true);
      expect(truncatedResult.onPointerOver).toBe(truncatedResult.expectedTitle);
      expect(truncatedResult.onPointerOut).toBeNull();
      expect(truncatedResult.onFocusIn).toBe(truncatedResult.expectedTitle);
      expect(truncatedResult.onFocusOut).toBeNull();
      expect(truncatedResult.unclippedTitle).toBeNull();

      await page.waitForFunction(
        () => {
          const area = [...document.querySelectorAll<HTMLElement>("[data-scroll-area]")].find(
            (candidate) => {
              const viewport = candidate.querySelector<HTMLElement>(".scroll-area-viewport");
              return viewport !== null && viewport.scrollWidth > viewport.clientWidth;
            },
          );
          const bar = area?.querySelector<HTMLElement>(".scroll-bar") ?? null;
          const thumb = area?.querySelector<HTMLElement>(".scroll-bar-thumb") ?? null;
          return (
            bar?.dataset.overflow === "true" &&
            thumb !== null &&
            thumb.getBoundingClientRect().width > 0
          );
        },
        undefined,
        { timeout: 5_000 },
      );

      await page.locator("#usage button[data-copy-text]").first().click();
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>("#usage button[data-copy-text]")?.dataset
            .copied === "true",
        undefined,
        { timeout: 5_000 },
      );
      const copiedState = await page.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>("#usage button[data-copy-text]");
        return {
          copied: button?.dataset.copied ?? null,
          idleShown:
            button?.querySelector('[data-copy-icon="idle"]')?.getAttribute("data-shown") ?? null,
          doneShown:
            button?.querySelector('[data-copy-icon="done"]')?.getAttribute("data-shown") ?? null,
          statusRole: button?.nextElementSibling?.getAttribute("role") ?? null,
          statusText: button?.nextElementSibling?.textContent ?? null,
        };
      });
      expect(copiedState).toEqual({
        copied: "true",
        idleShown: "false",
        doneShown: "true",
        statusRole: "status",
        statusText: "Copied to clipboard",
      });

      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>("#usage button[data-copy-text]")?.dataset
            .copied === "false",
        undefined,
        { timeout: 5_000 },
      );
      const resetState = await page.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>("#usage button[data-copy-text]");
        return {
          copied: button?.dataset.copied ?? null,
          idleShown:
            button?.querySelector('[data-copy-icon="idle"]')?.getAttribute("data-shown") ?? null,
          doneShown:
            button?.querySelector('[data-copy-icon="done"]')?.getAttribute("data-shown") ?? null,
          statusText: button?.nextElementSibling?.textContent ?? null,
        };
      });
      expect(resetState).toEqual({
        copied: "false",
        idleShown: "true",
        doneShown: "false",
        statusText: "",
      });
      expect(errors).toHaveLength(0);
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it("caps automatic section chunk retries after a failed import while native controls keep working", async () => {
    const { server, origin } = await startStaticServer();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-US",
      });
      const page = await context.newPage();
      const exampleChunkRequests: string[] = [];
      page.on("request", (request) => {
        if (/\/assets\/use-cases-[^/]+\.js$/.test(request.url())) {
          exampleChunkRequests.push(request.url());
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
      await page.route("**/assets/use-cases-*.js", (route) => route.abort());
      await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      for (let index = 0; index < 4; index += 1) {
        await page.evaluate(async (step) => {
          document.querySelector("#examples")?.scrollIntoView({ block: "center" });
          window.scrollBy(0, step % 2 === 0 ? -80 : 80);
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
          );
        }, index);
        await page.waitForTimeout(150);
      }
      await page.waitForTimeout(500);
      expect(exampleChunkRequests).toHaveLength(1);

      await page.locator('label[for="use-cases-radio-ask"]').click();
      const askVisible = await page.evaluate(() => ({
        checked: document.querySelector<HTMLInputElement>("#use-cases-radio-ask")?.checked ?? false,
        display: getComputedStyle(document.querySelector<HTMLElement>("#use-cases-panel-ask")!)
          .display,
      }));
      expect(askVisible).toEqual({ checked: true, display: "grid" });
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);

  it("restores home head metadata on client navigation from the 404 page", async () => {
    const { server, origin } = await startStaticServer();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-US",
      });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("console", (message) => {
        if (message.type() !== "error") {
          return;
        }
        const url = message.location().url;
        if (url === `${origin}/missing-route` && message.text().includes("status of 404")) {
          return;
        }
        consoleErrors.push(`${message.text()} [${url}]`);
      });
      page.on("pageerror", (error) => {
        pageErrors.push(error.message);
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
      const head = () =>
        page.evaluate(() => ({
          robots: document.querySelector('meta[name="robots"]')?.getAttribute("content") ?? null,
          canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
          ogUrl: document.querySelector('meta[property="og:url"]')?.getAttribute("content") ?? null,
        }));

      await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      const home = await head();
      expect(home.robots).toBeTruthy();
      expect(home.canonical).toBeTruthy();
      expect(home.ogUrl).toBeTruthy();

      const response = await page.goto(`${origin}/missing-route`, {
        waitUntil: "load",
        timeout: 30_000,
      });
      expect(response?.status()).toBe(404);
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      const notFound = await head();
      expect(notFound.robots).toBe("noindex, follow");
      expect(notFound.canonical).toBeNull();
      expect(notFound.ogUrl).toBeNull();

      let abortedUseCasesOnce = false;
      await page.route("**/assets/use-cases-*.js", (route) => {
        if (!abortedUseCasesOnce) {
          abortedUseCasesOnce = true;
          return route.abort();
        }
        return route.continue();
      });

      const homeLink = page.getByRole("link", { name: /PR Agent home/i });
      const failedHoverPrefetch = page.waitForEvent("requestfailed", (request) =>
        /\/assets\/use-cases-[^/]+\.js$/.test(request.url()),
      );
      await homeLink.hover();
      await failedHoverPrefetch;
      expect(abortedUseCasesOnce).toBe(true);

      await homeLink.click();
      await page.waitForURL(`${origin}/`, { timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      await page.waitForSelector("#use-cases-radio-review", { state: "attached", timeout: 30_000 });
      await page.waitForSelector("#usage [data-scroll-area]", {
        state: "visible",
        timeout: 30_000,
      });
      await page.waitForFunction(
        (expected) =>
          document.querySelector('meta[name="robots"]')?.getAttribute("content") ===
            expected.robots &&
          document.querySelector('link[rel="canonical"]')?.getAttribute("href") ===
            expected.canonical &&
          document.querySelector('meta[property="og:url"]')?.getAttribute("content") ===
            expected.ogUrl,
        home,
        { timeout: 30_000 },
      );
      await page.unroute("**/assets/use-cases-*.js");
      expect(await head()).toEqual(home);
      expect(pageErrors).toHaveLength(0);
      expect(
        consoleErrors.filter(
          (entry) => !(entry.includes("assets/use-cases-") && entry.includes("ERR_FAILED")),
        ),
      ).toHaveLength(0);
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);

  it("starts analytics on the load timer without user interaction", async () => {
    const { server, origin } = await startStaticServer();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      browser = await chromium.launch({
        executablePath: chromiumPath(),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: "light",
        reducedMotion: "reduce",
        locale: "en-US",
        isMobile: true,
        hasTouch: true,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      const analyticsRequests: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("request", (request) => {
        if (/\/assets\/analytics-[^/]+\.js$/.test(request.url()))
          analyticsRequests.push(request.url());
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
      const analyticsRequest = page.waitForRequest(
        (request) => /\/assets\/analytics-[^/]+\.js$/.test(request.url()),
        { timeout: 10_000 },
      );

      await page.goto(`${origin}/`, { waitUntil: "load", timeout: 30_000 });
      await page.waitForSelector("h1", { state: "visible", timeout: 30_000 });
      expect(analyticsRequests).toHaveLength(0);
      await analyticsRequest;
      expect(analyticsRequests).toHaveLength(1);
      expect(errors).toHaveLength(0);
      await context.close();
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 60_000);
});
