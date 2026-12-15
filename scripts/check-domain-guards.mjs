import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const fail = (msg) => failures.push(msg);

const BANNED_PACKAGES = [
  {
    name: "knip",
    reason:
      "Architecture and import edges stay in test/architectureRules.test.ts; knip failed workspace resolution and the release-age gate.",
  },
  {
    name: "zod",
    reason: "Valibot is the single runtime validation library; keep zod out of dependencies.",
  },
  {
    name: "@cursor/sdk",
    reason: "The dual-runtime Cursor provider was retired for the single Pi-native runtime seam.",
  },
  {
    name: "@earendil-works/pi-coding-agent",
    reason:
      "Agent sessions run on @earendil-works/pi-agent-core and @earendil-works/pi-ai without coding-agent.",
  },
  {
    name: "effect",
    reason: "Web and worker run directly on node:http and plain async/await.",
  },
  {
    name: "@effect/platform-node",
    reason: "Web and worker run directly on node:http and plain async/await.",
  },
  {
    name: "quickjs-emscripten",
    reason: "Workspace Code Mode runs on native @earendil-works/pi-codemode without QuickJS.",
  },
  {
    name: "@jitl/quickjs-wasmfile-release-sync",
    reason: "Workspace Code Mode runs on native @earendil-works/pi-codemode without QuickJS.",
  },
  {
    name: "@ff-labs/fff-node",
    reason:
      "Workspace search runs in-process on git grep and git path ranking without an fff daemon.",
  },
];

const DISABLED_OXLINT_RULES = [
  {
    rule: "landmines-testing/no-test-doubles",
    reason:
      "Seam tests replace runAgentLoop and PrSurface factories, and isolated reviewers use createFakePiSession.",
  },
  {
    rule: "landmines-structure/colocated-tests",
    reason: "Tests live under root test/, and new test files are opt-in.",
  },
  {
    rule: "landmines-structure/test-file-names",
    reason: "The rule rejects src/prompts/tests/, which owns the tests specialist role.",
  },
];

const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonObject(relPath) {
  const absPath = path.join(ROOT, relPath);
  let raw;
  try {
    raw = fs.readFileSync(absPath, "utf8");
  } catch (error) {
    fail(`cannot read ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      fail(`${relPath} must contain a JSON object`);
      return null;
    }
    return parsed;
  } catch (error) {
    fail(`invalid JSON in ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function checkManifestDependencies(manifestPath, manifest) {
  for (const section of DEPENDENCY_SECTIONS) {
    if (!Object.hasOwn(manifest, section)) continue;
    const deps = manifest[section];
    if (!isPlainObject(deps)) {
      fail(`${manifestPath} ${section} must be a JSON object`);
      continue;
    }
    for (const banned of BANNED_PACKAGES) {
      if (Object.hasOwn(deps, banned.name)) {
        fail(`banned package ${banned.name} in ${manifestPath} ${section}: ${banned.reason}`);
      }
    }
  }
}

function checkBannedPackages() {
  const rootManifest = readJsonObject("package.json");
  if (rootManifest === null) return;
  const manifestPaths = ["package.json"];
  if (Object.hasOwn(rootManifest, "workspaces")) {
    if (
      !Array.isArray(rootManifest.workspaces) ||
      rootManifest.workspaces.some((ws) => typeof ws !== "string" || ws.length === 0)
    ) {
      fail("package.json workspaces must be an array of non-empty directory strings");
    } else {
      for (const ws of rootManifest.workspaces) {
        manifestPaths.push(path.posix.join(ws, "package.json"));
      }
    }
  }
  for (const manifestPath of manifestPaths) {
    const manifest = manifestPath === "package.json" ? rootManifest : readJsonObject(manifestPath);
    if (manifest !== null) checkManifestDependencies(manifestPath, manifest);
  }
}

function checkDisabledOxlintRules() {
  const oxlintConfig = readJsonObject(".oxlintrc.json");
  if (oxlintConfig === null) return;
  if (!isPlainObject(oxlintConfig.rules)) {
    fail(".oxlintrc.json rules must be a JSON object");
  } else {
    for (const entry of DISABLED_OXLINT_RULES) {
      if (
        !Object.hasOwn(oxlintConfig.rules, entry.rule) ||
        oxlintConfig.rules[entry.rule] !== "off"
      ) {
        fail(`.oxlintrc.json must set ${entry.rule} to "off": ${entry.reason}`);
      }
    }
  }
  if (!Object.hasOwn(oxlintConfig, "overrides")) return;
  if (!Array.isArray(oxlintConfig.overrides)) {
    fail(".oxlintrc.json overrides must be an array");
    return;
  }
  for (const [index, override] of oxlintConfig.overrides.entries()) {
    if (!isPlainObject(override)) {
      fail(`.oxlintrc.json overrides[${index}] must be a JSON object`);
      continue;
    }
    if (!Object.hasOwn(override, "rules")) continue;
    if (!isPlainObject(override.rules)) {
      fail(`.oxlintrc.json overrides[${index}].rules must be a JSON object`);
      continue;
    }
    for (const entry of DISABLED_OXLINT_RULES) {
      if (Object.hasOwn(override.rules, entry.rule) && override.rules[entry.rule] !== "off") {
        fail(`.oxlintrc.json overrides[${index}] must not enable ${entry.rule}: ${entry.reason}`);
      }
    }
  }
}

const migrationsDir = path.join(ROOT, "migrations");
const numbers = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .map((f) => {
    const m = f.match(/^(\d{3})_/);
    if (!m) fail(`migration without NNN_ prefix: ${f}`);
    return m ? Number(m[1]) : null;
  })
  .filter((n) => n !== null)
  .toSorted((a, b) => a - b);
const dupes = numbers.filter((n, i) => numbers.indexOf(n) !== i);
if (dupes.length > 0) fail(`duplicate migration numbers: ${[...new Set(dupes)].join(", ")}`);
for (let i = 0; i < numbers.length; i++) {
  if (numbers[i] !== i + 1) {
    fail(
      `migration numbering gap: expected ${String(i + 1).padStart(3, "0")}, have ${numbers.length} files ending at ${String(numbers[numbers.length - 1]).padStart(3, "0")}`,
    );
    break;
  }
}

const envKeys = fs.readFileSync(path.join(ROOT, "src", "settings", "envKeys.ts"), "utf8");
const llms = fs.readFileSync(path.join(ROOT, "site", "lib", "llmsKnowledge.ts"), "utf8");
for (const match of envKeys.matchAll(/"(FEATURE_[A-Z_]+)"/g)) {
  if (!llms.includes(match[1]))
    fail(`site drift: ${match[1]} missing from site/lib/llmsKnowledge.ts`);
}

function walkSourceFiles(dir, predicate) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".output") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full, predicate));
    } else if (entry.isFile() && predicate(entry.name)) {
      results.push(path.relative(ROOT, full).replaceAll(path.sep, "/"));
    }
  }
  return results;
}

function extractRelativeImportSpecifiers(content) {
  const specifiers = [];
  const importRe = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'`])([^"'`\r\n]+)\1/g;
  for (const match of content.matchAll(importRe)) {
    const spec = match[2];
    if (spec.startsWith("./") || spec.startsWith("../")) {
      specifiers.push(spec);
    }
  }
  return specifiers;
}

function resolvesIntoTree(relFile, specifier, forbiddenTree) {
  const resolved = path.resolve(path.dirname(path.join(ROOT, relFile)), specifier);
  const relTarget = path.relative(ROOT, resolved).split(path.sep).join("/");
  return relTarget === forbiddenTree || relTarget.startsWith(`${forbiddenTree}/`);
}

function checkSingleOwnerSeams() {
  const srcFiles = walkSourceFiles(path.join(ROOT, "src"), (name) => name.endsWith(".ts"));
  const siteFiles = walkSourceFiles(
    path.join(ROOT, "site"),
    (name) => name.endsWith(".ts") || name.endsWith(".tsx"),
  );

  const singleOwnerRules = [
    {
      label: "prSurfaceImpl import",
      pattern: /\bprSurfaceImpl\b/,
      allow: new Set(["src/github/prSurface.ts", "src/github/prSurfaceImpl.ts"]),
    },
    {
      label: "withWritablePrCheckout reference",
      pattern: /\bwithWritablePrCheckout\b/,
      allow: new Set([
        "src/prWorkspace/writablePrCheckout.ts",
        "src/agentWork/executors/triageExecutor.ts",
      ]),
    },
    {
      label: "DESCRIPTION_AGENT_BODY marker reference",
      pattern: /\b(?:DESCRIPTION_AGENT_BODY_(?:BEGIN|END)|PR_AGENT_DESCRIPTION_(?:BEGIN|END))\b/,
      allow: new Set(["src/settings/constants.ts", "src/agent/description/descriptionRender.ts"]),
    },
    {
      label: "CI_PROJECTION_QUEUE enqueue",
      pattern: /\bboss\.send(?:Debounced)?\s*\(\s*CI_PROJECTION_QUEUE\b/,
      allow: new Set(["src/agentWork/prHeadCiState.ts"]),
    },
    {
      label: "own review check or status literal",
      pattern: /"(?:PR Agent Review|pr-agent\/review)"/,
      allow: new Set([
        "src/agentWork/reviewVerdict.ts",
        "src/github/prSurfaceImpl.ts",
        "src/settings/reviewConstants.ts",
      ]),
    },
  ];

  for (const rel of srcFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const rule of singleOwnerRules) {
      if (!rule.allow.has(rel) && rule.pattern.test(content)) {
        fail(
          `single-owner seam violation (${rule.label}) in ${rel}; allowed only in ${[...rule.allow].join(", ")}`,
        );
      }
    }
    for (const spec of extractRelativeImportSpecifiers(content)) {
      if (resolvesIntoTree(rel, spec, "site")) {
        fail(`site isolation violation: ${rel} imports from site/ via ${spec}`);
      }
    }
  }

  for (const rel of siteFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const spec of extractRelativeImportSpecifiers(content)) {
      if (resolvesIntoTree(rel, spec, "src")) {
        fail(`site isolation violation: ${rel} imports from src/ via ${spec}`);
      }
    }
  }
}

function loadWorkspaceScripts(rootManifest) {
  const byWorkspace = new Map();
  if (rootManifest === null || !Array.isArray(rootManifest.workspaces)) {
    return byWorkspace;
  }
  for (const wsDir of rootManifest.workspaces) {
    if (typeof wsDir !== "string") continue;
    const manifestRel = path.posix.join(wsDir, "package.json");
    if (!fs.existsSync(path.join(ROOT, manifestRel))) continue;
    const wsManifest = readJsonObject(manifestRel);
    if (wsManifest === null || !isPlainObject(wsManifest.scripts)) continue;
    const scripts = new Set(Object.keys(wsManifest.scripts));
    byWorkspace.set(wsDir, scripts);
    if (typeof wsManifest.name === "string" && wsManifest.name.length > 0) {
      byWorkspace.set(wsManifest.name, scripts);
    }
  }
  return byWorkspace;
}

function parseNpmRunInvocation(rest) {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  let workspace = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--") return null;
    if (token.startsWith("--workspace=")) {
      workspace = token.slice("--workspace=".length);
      continue;
    }
    if (token === "--workspace" || token === "-w") {
      workspace = tokens[i + 1] ?? "";
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    const scriptName = token.replace(/[^a-zA-Z0-9:_-]+$/, "");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(scriptName)) return null;
    return { workspace, scriptName };
  }
  return null;
}

function checkDocLinksAndNpmScripts() {
  const rootManifest = readJsonObject("package.json");
  const validScripts =
    rootManifest !== null && isPlainObject(rootManifest.scripts)
      ? new Set(Object.keys(rootManifest.scripts))
      : null;
  const workspaceScripts = loadWorkspaceScripts(rootManifest);

  const docPaths = [
    "README.md",
    "AGENTS.md",
    "CLAUDE.md",
    "CONTEXT.md",
    "site/AGENTS.md",
    "site/DESIGN.md",
    ...walkSourceFiles(path.join(ROOT, "docs"), (name) => name.endsWith(".md")),
    ...walkSourceFiles(path.join(ROOT, "skills"), (name) => name.endsWith(".md")),
    ...walkSourceFiles(path.join(ROOT, ".pr-agent"), (name) => name.endsWith(".mdc")),
  ].filter((rel) => fs.existsSync(path.join(ROOT, rel)));

  for (const rel of docPaths) {
    const body = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const match of body.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]+)?\)/g)) {
      const target = match[1];
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      if (target.startsWith("/") || path.isAbsolute(target)) {
        fail(`broken relative markdown link in ${rel}: ${target} (absolute path outside repo)`);
        continue;
      }
      const resolved = path.resolve(path.dirname(path.join(ROOT, rel)), target);
      const relToRoot = path.relative(ROOT, resolved);
      if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
        fail(`broken relative markdown link in ${rel}: ${target} (escapes repo root)`);
        continue;
      }
      if (!fs.existsSync(resolved)) {
        fail(`broken relative markdown link in ${rel}: ${target}`);
      }
    }
    if (validScripts !== null) {
      for (const match of body.matchAll(/\bnpm run[ \t]+([^`"'\r\n)&|;]+)/g)) {
        const parsed = parseNpmRunInvocation(match[1]);
        if (parsed === null) continue;
        if (parsed.workspace !== null) {
          const wsScripts = workspaceScripts.get(parsed.workspace);
          if (wsScripts === undefined) {
            fail(
              `unknown workspace in npm script reference in ${rel}: npm run --workspace=${parsed.workspace} ${parsed.scriptName}`,
            );
          } else if (!wsScripts.has(parsed.scriptName)) {
            fail(
              `unknown workspace npm script referenced in ${rel}: npm run --workspace=${parsed.workspace} ${parsed.scriptName}`,
            );
          }
        } else if (!validScripts.has(parsed.scriptName)) {
          fail(`unknown npm script referenced in ${rel}: npm run ${parsed.scriptName}`);
        }
      }
    }
  }
}

checkBannedPackages();
checkDisabledOxlintRules();
checkSingleOwnerSeams();
checkDocLinksAndNpmScripts();

if (failures.length > 0) {
  console.error(`Domain guard failures:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("Domain guards passed.");
