import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { chromium } from "playwright-core";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const argValue = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? null);
};
const urlArg = argValue("--url") ?? process.env.SITE_URL ?? null;
const rendererArg = argValue("--renderer") ?? process.env.SITE_REPLAY_RENDERER ?? "both";
const compareDir = path.join(siteDir, "node_modules", ".cache", "site-compare");
const summaryPath = path.join(compareDir, "summary.json");
const outputPath = path.join(compareDir, "replay.json");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const COMPRESSIBLE = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".txt",
  ".xml",
  ".md",
  ".svg",
  ".webmanifest",
]);
const compressedCache = new Map();

function sendFile(req, res, target, status) {
  const ext = path.extname(target);
  const headers = { "content-type": MIME[ext] ?? "application/octet-stream" };
  const acceptsBrotli = (req.headers["accept-encoding"] ?? "").includes("br");
  if (status === 200 && COMPRESSIBLE.has(ext) && acceptsBrotli) {
    let body = compressedCache.get(target);
    if (body === undefined) {
      body = zlib.brotliCompressSync(fs.readFileSync(target));
      compressedCache.set(target, body);
    }
    headers["content-encoding"] = "br";
    headers["content-length"] = String(body.length);
    res.writeHead(200, headers);
    res.end(body);
    return;
  }
  res.writeHead(status, headers);
  fs.createReadStream(target).pipe(res);
}

function primeCompression(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      primeCompression(full);
    } else if (COMPRESSIBLE.has(path.extname(entry.name)) && !compressedCache.has(full)) {
      compressedCache.set(full, zlib.brotliCompressSync(fs.readFileSync(full)));
    }
  }
}

function startStaticServer(distDir) {
  const root = path.resolve(distDir);
  primeCompression(root);
  const server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(requestUrl.pathname);
    const target =
      pathname === "/" ? path.join(root, "index.html") : path.normalize(path.join(root, pathname));
    if (target.startsWith(root) && fs.existsSync(target) && fs.statSync(target).isFile()) {
      sendFile(req, res, target, 200);
      return;
    }
    const fallback = path.join(root, "404.html");
    if (fs.existsSync(fallback)) {
      sendFile(req, res, fallback, 404);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function chromiumPath() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    "/usr/local/bin/chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    chromium.executablePath(),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const initScript = () => {
  const metrics = (window.replayMetrics = {
    lcp: null,
    fcp: null,
    cls: 0,
    usable: null,
    longTasks: [],
  });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        metrics.lcp = entry.startTime;
      }
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) metrics.cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === "first-contentful-paint") metrics.fcp = entry.startTime;
      }
    }).observe({ type: "paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        metrics.longTasks.push(Math.max(0, entry.duration - 50));
      }
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // Browsers without a PerformanceObserver type skip that metric.
  }
  const markUsable = () => {
    if (metrics.usable !== null) return;
    const heading = document.querySelector("h1");
    const visible = heading !== null && heading.getBoundingClientRect().height > 0;
    const fonts = document.fonts?.status === "loaded";
    if (visible && fonts) {
      requestAnimationFrame(() => {
        if (metrics.usable === null) metrics.usable = performance.now();
      });
      return;
    }
    requestAnimationFrame(markUsable);
  };
  requestAnimationFrame(markUsable);
};

async function navigationMetrics(page) {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const resources = performance.getEntriesByType("resource");
    const jsBytes = resources
      .filter((entry) => entry.name.endsWith(".js"))
      .reduce((total, entry) => total + (entry.transferSize || 0), 0);
    return {
      fcp: window.replayMetrics?.fcp ?? null,
      lcp: window.replayMetrics?.lcp ?? null,
      cls: window.replayMetrics?.cls ?? 0,
      usableMs: window.replayMetrics?.usable ?? null,
      tbtProxy: window.replayMetrics?.longTasks?.reduce((a, b) => a + b, 0) ?? 0,
      domContentLoadedMs: nav?.domContentLoadedEventEnd ?? null,
      loadMs: nav?.loadEventEnd ?? null,
      responseEndMs: nav?.responseEnd ?? null,
      transferJsBytes: jsBytes,
      domNodes: document.querySelectorAll("*").length,
    };
  });
}

function watchErrors(page, errors, ignorePath = null) {
  page.on("console", (message) => {
    if (!["error", "warning"].includes(message.type())) return;
    const text = message.text();
    if (text.startsWith("Failed to load resource:")) return;
    if (text.includes("/_vercel/insights/script.js")) return;
    errors.push(`${message.type()}: ${text.slice(0, 240)}`);
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message.slice(0, 240)}`));
  page.on("response", (response) => {
    if (response.status() < 400) return;
    const url = response.url();
    if (url.endsWith("/_vercel/insights/script.js")) return;
    if (ignorePath !== null && new URL(url).pathname === ignorePath && response.status() === 404)
      return;
    errors.push(`http ${response.status()}: ${url.slice(0, 200)}`);
  });
}

async function openPage(context, baseUrl) {
  const page = await context.newPage();
  const errors = [];
  watchErrors(page, errors);
  await page.addInitScript(initScript);
  const response = await page.goto(baseUrl, { waitUntil: "load" });
  await page.waitForTimeout(700);
  return { page, errors, status: response?.status() ?? 0 };
}

async function runRenderer(baseUrl, browser) {
  const result = {};
  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { page, errors } = await openPage(context, `${baseUrl}/`);
    result.cold = await navigationMetrics(page);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    const readTabsState = () =>
      page.evaluate(() => ({
        selected: [...document.querySelectorAll("input.tabs-radio")].map((radio) =>
          String(radio.checked),
        ),
        visible: [...document.querySelectorAll(".tabs-panel")]
          .filter((panel) => getComputedStyle(panel).display !== "none")
          .map((panel) => panel.id),
      }));
    await page.evaluate(() => {
      const first = document.querySelector("input.tabs-radio");
      first?.scrollIntoView({ block: "center" });
      first?.focus();
    });
    const arrowStart = performance.now();
    await page.keyboard.press("ArrowRight");
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const arrowMs = performance.now() - arrowStart;
    const afterArrow = await readTabsState();
    const endStart = performance.now();
    await page.keyboard.press("End");
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const endMs = performance.now() - endStart;
    const afterEnd = await readTabsState();
    result.tabs = { arrowMs, endMs, afterArrow, afterEnd };

    result.faq = await page.evaluate(async () => {
      const details = [...document.querySelectorAll("details.disclosure")].filter((item) =>
        item.closest("#faq"),
      );
      const target = details[1];
      const summary = target.querySelector("summary");
      summary.scrollIntoView({ block: "center" });
      const start = performance.now();
      summary.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        ms: performance.now() - start,
        open: target.open,
        name: target.getAttribute("name"),
      };
    });

    result.theme = await page.evaluate(async () => {
      const before = document.documentElement.dataset.theme;
      const dark = document.querySelector('button[aria-label="Dark theme"]');
      const start = performance.now();
      dark.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const darkMs = performance.now() - start;
      const mid = document.documentElement.dataset.theme;
      const light = document.querySelector('button[aria-label="Light theme"]');
      light?.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        ms: performance.now() - start,
        darkMs,
        before,
        mid,
        after: document.documentElement.dataset.theme,
      };
    });

    const copyStart = Date.now();
    const copyButton = page.getByRole("button", { name: /Copy prompt/ });
    await copyButton.click();
    await page.waitForFunction(
      () => document.querySelector('button[data-copy-text][data-copied="true"]') !== null,
    );
    result.copy = await page.evaluate(async () => ({
      copied: document.querySelector('button[data-copy-text][data-copied="true"]') !== null,
      clip: (await navigator.clipboard.readText()).slice(0, 80),
      labels: [...document.querySelectorAll("button")]
        .map((button) => button.textContent.trim())
        .filter((label) => label.includes("Copied") || label.includes("Copy prompt"))
        .slice(0, 3),
    }));
    result.copy.ms = Date.now() - copyStart;

    await page.waitForTimeout(1400);
    result.vaq = await page.evaluate(() =>
      (window.vaq ?? []).map((entry) => [
        entry[0],
        typeof entry[1] === "object" ? Object.keys(entry[1]) : entry[1],
      ]),
    );

    const reloadStart = Date.now();
    await page.reload({ waitUntil: "load" });
    result.warmReloadWallMs = Date.now() - reloadStart;
    await page.waitForTimeout(300);
    result.warmReload = await navigationMetrics(page);
    result.errors = errors;
    await context.close();
  }

  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: "light",
    });
    const { page, errors } = await openPage(context, `${baseUrl}/`);
    await page.getByRole("button", { name: "Open menu" }).click();
    await page.waitForTimeout(220);
    result.mobileOpen = await page.evaluate(() => ({
      open: document.querySelector("#mobile-menu")?.getAttribute("data-open"),
      display: getComputedStyle(document.querySelector("#mobile-menu")).display,
      expanded: document
        .querySelector("button[aria-controls=mobile-menu]")
        ?.getAttribute("aria-expanded"),
      inert: [...document.querySelectorAll("main, .page-frame > footer")].map((node) =>
        node.hasAttribute("inert"),
      ),
    }));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    result.mobileClosed = await page.evaluate(() => ({
      open: document.querySelector("#mobile-menu")?.getAttribute("data-open"),
      expanded: document
        .querySelector("button[aria-controls=mobile-menu]")
        ?.getAttribute("aria-expanded"),
      focused: document.activeElement?.getAttribute("aria-label"),
    }));
    await page.getByRole("button", { name: "Open menu" }).click();
    await page.waitForTimeout(220);
    await page.locator("#mobile-menu a", { hasText: "Pricing" }).click();
    await page.waitForTimeout(450);
    result.mobileNav = await page.evaluate(() => ({
      open: document.querySelector("#mobile-menu")?.getAttribute("data-open"),
      hash: location.hash,
    }));
    result.mobileErrors = errors;
    await context.close();
  }

  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    const page = await context.newPage();
    const errors = [];
    watchErrors(page, errors, "/missing-route");
    const response = await page.goto(`${baseUrl}/missing-route`, { waitUntil: "load" });
    await page.waitForTimeout(500);
    result.notFound = await page.evaluate(() => ({
      status: document.title,
      robots: document.querySelector("meta[name=robots]")?.getAttribute("content"),
      canonical: Boolean(document.querySelector("link[rel=canonical]")),
      ogUrl: Boolean(document.querySelector('meta[property="og:url"]')),
      h1: document.querySelector("h1")?.textContent,
    }));
    result.notFound.httpStatus = response?.status() ?? 0;
    const start = Date.now();
    await page.locator("a", { hasText: "Go to the landing page" }).click();
    await page.waitForSelector("#hero-heading", { state: "visible" });
    await page.waitForTimeout(150);
    result.nav404toHome = await page.evaluate(() => ({
      url: location.pathname,
      title: document.title,
      robots: document.querySelector("meta[name=robots]")?.getAttribute("content"),
      canonical: document.querySelector("link[rel=canonical]")?.getAttribute("href"),
      ogUrl: document.querySelector('meta[property="og:url"]')?.getAttribute("content"),
      heroVisible:
        (document.querySelector("#hero-heading")?.getBoundingClientRect().height ?? 0) > 0,
    }));
    result.nav404toHome.ms = Date.now() - start;
    result.navErrors = errors;
    await context.close();
  }

  return result;
}

function checks(result) {
  return {
    tabs:
      result.tabs.afterArrow.visible.length === 1 &&
      result.tabs.afterArrow.selected[0] === "false" &&
      result.tabs.afterArrow.selected[1] === "true" &&
      result.tabs.afterEnd.selected.length === 4 &&
      result.tabs.afterEnd.selected[3] === "true",
    faq: result.faq.open === true && result.faq.name === "faq",
    theme: result.theme.mid === "dark" && result.theme.after === "light",
    copy: result.copy.copied === true && result.copy.clip.length > 0,
    mobile:
      result.mobileOpen.open === "true" &&
      result.mobileOpen.expanded === "true" &&
      result.mobileOpen.inert.every(Boolean) &&
      result.mobileClosed.open === "false" &&
      result.mobileClosed.expanded === "false" &&
      result.mobileClosed.focused === "Open menu" &&
      result.mobileNav.open === "false" &&
      result.mobileNav.hash === "#pricing",
    notFound:
      result.notFound.httpStatus === 404 &&
      result.notFound.robots === "noindex, follow" &&
      result.notFound.canonical === false &&
      result.notFound.ogUrl === false,
    nav404toHome:
      result.nav404toHome.url === "/" &&
      result.nav404toHome.robots?.startsWith("index, follow") === true &&
      Boolean(result.nav404toHome.canonical) &&
      Boolean(result.nav404toHome.ogUrl) &&
      result.nav404toHome.heroVisible === true,
    errors:
      result.errors.length === 0 &&
      result.mobileErrors.length === 0 &&
      result.navErrors.length === 0,
  };
}

function printResult(label, result, passed) {
  console.log(`\n${label}`);
  console.log(
    `  cold: fcp=${result.cold.fcp?.toFixed(1)}ms lcp=${result.cold.lcp?.toFixed(1)}ms usable=${result.cold.usableMs?.toFixed(1)}ms dcl=${result.cold.domContentLoadedMs?.toFixed(1)}ms load=${result.cold.loadMs?.toFixed(1)}ms cls=${result.cold.cls.toFixed(5)} tbtProxy=${result.cold.tbtProxy.toFixed(1)}ms js=${result.cold.transferJsBytes}B`,
  );
  console.log(
    `  warm reload: fcp=${result.warmReload.fcp?.toFixed(1)}ms dcl=${result.warmReload.domContentLoadedMs?.toFixed(1)}ms wall=${result.warmReloadWallMs}ms`,
  );
  console.log(
    `  interactions: tabs=${result.tabs.arrowMs.toFixed(1)}ms/${result.tabs.endMs.toFixed(1)}ms faq=${result.faq.ms.toFixed(1)}ms theme=${result.theme.darkMs.toFixed(1)}ms (roundtrip ${result.theme.ms.toFixed(1)}ms) copy=${result.copy.ms}ms 404->home=${result.nav404toHome.ms}ms`,
  );
  console.log(`  checks: ${JSON.stringify(passed)}`);
}

const browser = await chromium.launch({
  executablePath: chromiumPath(),
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const runs = [];
try {
  if (urlArg) {
    const result = await runRenderer(urlArg, browser);
    runs.push({ label: urlArg, result, passed: checks(result) });
  } else {
    const renderers =
      rendererArg === "both"
        ? ["redact", "react-dom"]
        : [rendererArg === "react-dom" ? "react-dom" : "redact"];
    for (const renderer of renderers) {
      const distDir =
        renderer === "redact"
          ? path.join(siteDir, "dist")
          : path.join(siteDir, "node_modules", ".cache", "site-compare", "react-dom");
      if (!fs.existsSync(path.join(distDir, "index.html"))) {
        if (renderer === "react-dom") {
          throw new Error(
            "Missing React DOM build. Run `bun run --cwd site build:compare` before `bun run --cwd site replay`.",
          );
        }
        throw new Error("Missing dist/index.html. Run `bun --cwd site run build` first.");
      }
      const { server, baseUrl } = await startStaticServer(distDir);
      try {
        const result = await runRenderer(baseUrl, browser);
        runs.push({ label: renderer, result, passed: checks(result) });
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
  }
} finally {
  await browser.close();
}

let failed = false;
for (const run of runs) {
  printResult(run.label, run.result, run.passed);
  if (Object.values(run.passed).some((value) => !value)) {
    failed = true;
    console.error(`FAIL ${run.label}: ${JSON.stringify(run.passed)}`);
  }
}

if (!urlArg && runs.length === 2) {
  const redact = runs.find((run) => run.label === "redact");
  const reactDom = runs.find((run) => run.label === "react-dom");
  if (redact && reactDom) {
    const coldBytes = fs.existsSync(summaryPath)
      ? JSON.parse(fs.readFileSync(summaryPath, "utf8"))
      : null;
    console.log("\nRedact vs React DOM:");
    console.log(
      `  cold usable: redact=${redact.result.cold.usableMs?.toFixed(1)}ms react-dom=${reactDom.result.cold.usableMs?.toFixed(1)}ms`,
    );
    console.log(
      `  cold lcp: redact=${redact.result.cold.lcp?.toFixed(1)}ms react-dom=${reactDom.result.cold.lcp?.toFixed(1)}ms`,
    );
    console.log(
      `  tabs: redact=${redact.result.tabs.arrowMs.toFixed(1)}ms react-dom=${reactDom.result.tabs.arrowMs.toFixed(1)}ms`,
    );
    if (coldBytes) {
      console.log(
        `  cold entry JS: redact=${coldBytes.redact.coldEntryJs}B react-dom=${coldBytes.reactDom.coldEntryJs}B`,
      );
      if (coldBytes.redact.coldEntryJs >= coldBytes.reactDom.coldEntryJs) {
        console.error("Redact does not improve cold entry JS on this commit; ship React DOM.");
        failed = true;
      }
    }
    fs.mkdirSync(compareDir, { recursive: true });
    fs.writeFileSync(
      outputPath,
      `${JSON.stringify(
        {
          commit: process.env.GITHUB_SHA ?? null,
          runs: runs.map((run) => ({
            renderer: run.label,
            result: run.result,
            passed: run.passed,
          })),
          summary: coldBytes,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`Replay written to ${path.relative(siteDir, outputPath)}`);
  }
}

if (failed) process.exit(1);
console.log("Replay checks passed.");
