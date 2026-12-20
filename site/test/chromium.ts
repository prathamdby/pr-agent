import fs from "node:fs";
import { chromium } from "playwright-core";

export function chromiumPath(): string {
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
  throw new Error("No Chromium executable found for the browser tests");
}
