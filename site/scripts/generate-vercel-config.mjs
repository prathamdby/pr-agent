import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ASSET_CACHE_RULES, SITE_ROUTES } from "../lib/routeManifest.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const defaultConfigPath = path.join(siteDir, "vercel.json");

function escapeRegexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readBunPackageSpecifier() {
  const pkgPath = path.join(siteDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const spec = pkg.packageManager;
  if (typeof spec !== "string" || !/^bun@\d+\.\d+\.\d+$/.test(spec)) {
    throw new Error(`Invalid packageManager in site/package.json: ${String(spec)}`);
  }
  return spec;
}

function destinationForRoute(route) {
  switch (route.kind) {
    case "home":
      return "/api/home";
    case "index-markdown":
      return "/api/index-md";
    case "llms-query-text":
      return "/api/llms";
    case "llms-query-json":
      return "/api/llms-json";
    case "mcp":
      return "/api/mcp";
    case "document":
      if (route.docKey === undefined) {
        throw new Error(`Document route ${route.pathname} is missing docKey`);
      }
      return `/api/document?doc=${route.docKey}`;
    default: {
      throw new Error(`Unhandled route kind for ${route.pathname}: ${String(route.kind)}`);
    }
  }
}

export function buildVercelConfig() {
  const bunSpec = readBunPackageSpecifier();
  const assetRoutes = ASSET_CACHE_RULES.map((rule) => ({
    src: `^${rule.pattern}$`,
    headers: {
      "cache-control": rule.cacheControl,
    },
    continue: true,
  }));

  const publicRoutes = SITE_ROUTES.map((route) => ({
    src: `^${escapeRegexLiteral(route.pathname)}$`,
    dest: destinationForRoute(route),
  }));

  const staticHtmlRoutes = [
    {
      src: "^/index\\.html$",
      dest: "/api/home",
    },
    {
      src: "^/404\\.html$",
      dest: "/api/not-found?path=404.html",
    },
  ];

  const directApiBlock = {
    src: "^/(api(?:/.*)?)$",
    dest: "/api/not-found?path=$1",
  };

  const fallbackRoute = {
    src: "^/(.*)$",
    dest: "/api/not-found?path=$1",
  };

  return {
    $schema: "https://openapi.vercel.sh/vercel.json",
    framework: "vite",
    installCommand: `sh scripts/install-bun.sh ${bunSpec}`,
    buildCommand: "/tmp/pr-agent-bun/bin/bun run build",
    outputDirectory: "dist",
    routes: [
      ...assetRoutes,
      ...publicRoutes,
      ...staticHtmlRoutes,
      directApiBlock,
      {
        handle: "filesystem",
      },
      fallbackRoute,
    ],
    functions: {
      "api/home.ts": {
        includeFiles: "{dist/index.html,.generated/content-revision.json}",
      },
      "api/document.ts": {
        includeFiles: ".generated/content-revision.json",
      },
      "api/index-md.ts": {
        includeFiles: ".generated/content-revision.json",
      },
      "api/not-found.ts": {
        includeFiles: "dist/404.html",
      },
    },
  };
}

export function renderVercelConfig() {
  return `${JSON.stringify(buildVercelConfig(), null, 2)}\n`;
}

export function checkVercelConfig(configPath = defaultConfigPath) {
  const expectedText = renderVercelConfig();
  if (!fs.existsSync(configPath)) {
    return {
      ok: false,
      reason: `Missing ${configPath}. Run: bun run --cwd site emit:vercel`,
    };
  }
  const actualText = fs.readFileSync(configPath, "utf8");
  let parsedActual;
  try {
    parsedActual = JSON.parse(actualText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `Malformed JSON in ${configPath} (${detail}). Run: bun run --cwd site emit:vercel`,
    };
  }
  const expectedObject = buildVercelConfig();
  if (
    JSON.stringify(parsedActual) !== JSON.stringify(expectedObject) ||
    actualText !== expectedText
  ) {
    return {
      ok: false,
      reason: `${configPath} is out of date with site/lib/routeManifest.ts. Run: bun run --cwd site emit:vercel`,
    };
  }
  return { ok: true, reason: null };
}

export function emitVercelConfig(configPath = defaultConfigPath) {
  const rendered = renderVercelConfig();
  fs.writeFileSync(configPath, rendered, "utf8");
  return rendered;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check") {
    const result = checkVercelConfig();
    if (!result.ok) {
      console.error(result.reason);
      process.exit(1);
    }
    console.log("site/vercel.json is up to date.");
  } else if (args.length === 0) {
    emitVercelConfig();
    console.log("Emitted site/vercel.json");
  } else {
    console.error("Usage: bun scripts/generate-vercel-config.mjs [--check]");
    process.exit(1);
  }
}
