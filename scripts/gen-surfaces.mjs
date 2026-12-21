import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENV, EXTERNAL_ENV } from "../src/settings/index.ts";
import { buildKnowledgeChunks, buildLlmsTxt } from "../site/lib/llmsKnowledgeBuilder.ts";
import {
  CONFIGURATION_FEATURE_ORDER,
  CONFIGURATION_REQUIRED_ORDER,
  CONFIGURATION_TUNING_ORDER,
  ENV_EXAMPLE_FOOTER_SECTION,
  ENV_EXAMPLE_HEADER_LINES,
  ENV_EXAMPLE_SECTIONS,
  ENV_SURFACES,
  EXTERNAL_ENV_ORDER,
  EXTERNAL_ENV_SURFACES,
  FEATURE_SURFACES,
  buildSiteRegistryProjection,
  formatDocDefault,
  resolveEnvExampleValue,
} from "./surfaceRegistry.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function assertRegistryCompleteness() {
  const envKeys = Object.values(ENV);
  const externalKeys = Object.values(EXTERNAL_ENV);
  const featureKeys = envKeys.filter((key) => key.startsWith("FEATURE_"));

  const docEnvKeys = [
    ...CONFIGURATION_FEATURE_ORDER,
    ...CONFIGURATION_REQUIRED_ORDER,
    ...CONFIGURATION_TUNING_ORDER,
  ];
  assertExactSet("docs/configuration.md ENV order", docEnvKeys, envKeys);
  assertExactSet("docs/configuration.md EXTERNAL_ENV order", EXTERNAL_ENV_ORDER, externalKeys);
  assertExactSet("docs/features.md FEATURE_* order", CONFIGURATION_FEATURE_ORDER, featureKeys);
  assertExactSet("FEATURE_SURFACES keys", Object.keys(FEATURE_SURFACES), featureKeys);

  for (const key of CONFIGURATION_FEATURE_ORDER) {
    if (ENV_SURFACES[key].docSection !== "features") {
      throw new Error(`ENV_SURFACES.${key} must have docSection "features"`);
    }
  }
  for (const key of CONFIGURATION_REQUIRED_ORDER) {
    if (ENV_SURFACES[key].docSection !== "required") {
      throw new Error(`ENV_SURFACES.${key} must have docSection "required"`);
    }
  }
  for (const key of CONFIGURATION_TUNING_ORDER) {
    if (ENV_SURFACES[key].docSection !== "tuning") {
      throw new Error(`ENV_SURFACES.${key} must have docSection "tuning"`);
    }
  }

  const exampleKeys = ENV_EXAMPLE_SECTIONS.flatMap((section) => [...section.keys]);
  assertExactSet(".env.example keys", exampleKeys, [...envKeys, ...externalKeys]);
}

export function assertExactSet(label, actual, expected) {
  const seen = new Set();
  for (const key of actual) {
    if (seen.has(key)) {
      throw new Error(`${label} contains duplicate key: ${key}`);
    }
    seen.add(key);
  }
  const expectedSet = new Set(expected);
  const missing = expected.filter((key) => !seen.has(key));
  const extra = actual.filter((key) => !expectedSet.has(key));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `${label} mismatch: missing=[${missing.join(", ")}] extra=[${extra.join(", ")}]`,
    );
  }
}

function renderMarkdownTable(headers, rows) {
  const widths = headers.map((header, columnIndex) =>
    Math.max(3, header.length, ...rows.map((row) => row[columnIndex].length)),
  );
  const formatRow = (cells) =>
    `| ${cells.map((cell, columnIndex) => cell.padEnd(widths[columnIndex])).join(" | ")} |`;
  const divider = `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`;
  return [formatRow(headers), divider, ...rows.map(formatRow)].join("\n");
}

function renderEnvExample() {
  const lines = ENV_EXAMPLE_HEADER_LINES.map((line) => `# ${line}`);

  for (const section of ENV_EXAMPLE_SECTIONS) {
    lines.push("", `# --- ${section.heading} ---`);
    for (const comment of section.introComments ?? []) {
      lines.push(`# ${comment}`);
    }
    for (const key of section.keys) {
      const isExternal = key in EXTERNAL_ENV_SURFACES;
      const spec = isExternal ? EXTERNAL_ENV_SURFACES[key] : ENV_SURFACES[key];
      if (!isExternal && spec.blankLineBefore) {
        lines.push("");
      }
      for (const comment of spec.exampleComments ?? []) {
        lines.push(`# ${comment}`);
      }
      const value = resolveEnvExampleValue(key);
      if (isExternal && spec.commentedOut) {
        lines.push(`# ${key}=${value}`);
      } else {
        lines.push(`${key}=${value}`);
      }
    }
  }

  lines.push("", `# --- ${ENV_EXAMPLE_FOOTER_SECTION.heading} ---`);
  for (const line of ENV_EXAMPLE_FOOTER_SECTION.lines) {
    lines.push(`# ${line}`);
  }
  lines.push("");
  return lines.join("\n");
}

function renderConfigurationFeaturesTable() {
  const rows = CONFIGURATION_FEATURE_ORDER.map((key) => {
    const spec = ENV_SURFACES[key];
    const values = (spec.allowedValues ?? []).map((value) => `\`${String(value)}\``).join(", ");
    return [spec.label, `\`${key}\``, formatDocDefault(spec), values];
  });
  return renderMarkdownTable(["Name", "Env var", "Default", "Values"], rows);
}

function renderConfigurationEnvTable(order) {
  const rows = order.map((key) => {
    const spec = ENV_SURFACES[key];
    return [spec.label, `\`${key}\``, formatDocDefault(spec), spec.notes];
  });
  return renderMarkdownTable(["Name", "Env var", "Default", "Notes"], rows);
}

function renderConfigurationExternalSecretsTable() {
  const rows = EXTERNAL_ENV_ORDER.map((key) => [`\`${key}\``, EXTERNAL_ENV_SURFACES[key].purpose]);
  return renderMarkdownTable(["Env var", "Purpose"], rows);
}

function renderFeaturesTable() {
  const rows = CONFIGURATION_FEATURE_ORDER.map((key) => {
    const envSpec = ENV_SURFACES[key];
    const featureSpec = FEATURE_SURFACES[key];
    const values = (envSpec.allowedValues ?? [])
      .map((value) => `\`${String(value)}\``)
      .join(" \\| ");
    return [
      `\`${key}\``,
      values,
      formatDocDefault(envSpec),
      featureSpec.spendsTokens,
      featureSpec.summary,
    ];
  });
  return renderMarkdownTable(
    ["Setting", "Values", "Default", "Spends tokens?", "What it does"],
    rows,
  );
}

function formatJsonValue(value, indent, linePrefixLength) {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const allPrimitive = value.every(
      (item) => item === null || (typeof item !== "object" && typeof item !== "function"),
    );
    if (allPrimitive) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      if (linePrefixLength + inline.length <= 100) {
        return inline;
      }
    }
    const nextIndent = indent + 2;
    const pad = " ".repeat(nextIndent);
    const items = value.map((item) => `${pad}${formatJsonValue(item, nextIndent, nextIndent)}`);
    return `[\n${items.join(",\n")}\n${" ".repeat(indent)}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const nextIndent = indent + 2;
    const pad = " ".repeat(nextIndent);
    const lines = entries.map(([key, entryValue]) => {
      const prefix = `${pad}${JSON.stringify(key)}: `;
      return `${prefix}${formatJsonValue(entryValue, nextIndent, prefix.length)}`;
    });
    return `{\n${lines.join(",\n")}\n${" ".repeat(indent)}}`;
  }
  return JSON.stringify(value);
}

function replaceGeneratedRegion(source, regionId, replacement, relPath) {
  const startMarker = `<!-- GENERATED:${regionId}:start -->`;
  const endMarker = `<!-- GENERATED:${regionId}:end -->`;
  const startIndex = source.indexOf(startMarker);
  if (startIndex === -1) {
    throw new Error(`${relPath} is missing start marker ${startMarker}`);
  }
  if (source.indexOf(startMarker, startIndex + startMarker.length) !== -1) {
    throw new Error(`${relPath} contains duplicate start marker ${startMarker}`);
  }
  const endIndex = source.indexOf(endMarker);
  if (endIndex === -1) {
    throw new Error(`${relPath} is missing end marker ${endMarker}`);
  }
  if (source.indexOf(endMarker, endIndex + endMarker.length) !== -1) {
    throw new Error(`${relPath} contains duplicate end marker ${endMarker}`);
  }
  if (endIndex <= startIndex) {
    throw new Error(`${relPath} has end marker before start marker for ${regionId}`);
  }
  return `${source.slice(0, startIndex + startMarker.length)}\n\n${replacement}\n\n${source.slice(endIndex)}`;
}

export function buildExpectedSurfaces(rootDir = ROOT) {
  assertRegistryCompleteness();

  const configurationPath = path.join(rootDir, "docs", "configuration.md");
  let configurationDoc = fs.readFileSync(configurationPath, "utf8");
  configurationDoc = replaceGeneratedRegion(
    configurationDoc,
    "configuration-features",
    renderConfigurationFeaturesTable(),
    "docs/configuration.md",
  );
  configurationDoc = replaceGeneratedRegion(
    configurationDoc,
    "configuration-required",
    renderConfigurationEnvTable(CONFIGURATION_REQUIRED_ORDER),
    "docs/configuration.md",
  );
  configurationDoc = replaceGeneratedRegion(
    configurationDoc,
    "configuration-tuning",
    renderConfigurationEnvTable(CONFIGURATION_TUNING_ORDER),
    "docs/configuration.md",
  );
  configurationDoc = replaceGeneratedRegion(
    configurationDoc,
    "configuration-external-secrets",
    renderConfigurationExternalSecretsTable(),
    "docs/configuration.md",
  );

  const featuresPath = path.join(rootDir, "docs", "features.md");
  const featuresDoc = replaceGeneratedRegion(
    fs.readFileSync(featuresPath, "utf8"),
    "features-table",
    renderFeaturesTable(),
    "docs/features.md",
  );

  const siteRegistry = buildSiteRegistryProjection(rootDir);
  const generatedRegistryJson = `${formatJsonValue(siteRegistry, 0, 0)}\n`;
  const llmsTxt = buildLlmsTxt(buildKnowledgeChunks(siteRegistry));

  return [
    {
      relPath: ".env.example",
      absPath: path.join(rootDir, ".env.example"),
      content: renderEnvExample(),
    },
    { relPath: "docs/configuration.md", absPath: configurationPath, content: configurationDoc },
    { relPath: "docs/features.md", absPath: featuresPath, content: featuresDoc },
    {
      relPath: "site/lib/generatedRegistry.json",
      absPath: path.join(rootDir, "site", "lib", "generatedRegistry.json"),
      content: generatedRegistryJson,
    },
    {
      relPath: "site/public/llms.txt",
      absPath: path.join(rootDir, "site", "public", "llms.txt"),
      content: llmsTxt,
    },
  ];
}

function writeAtomic(filePath, content) {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, content, "utf8");
  fs.renameSync(tempPath, filePath);
}

export function syncGeneratedSurfaces(rootDir = ROOT, { checkOnly = false } = {}) {
  const expected = buildExpectedSurfaces(rootDir);
  const drifted = [];

  for (const target of expected) {
    const current = fs.existsSync(target.absPath) ? fs.readFileSync(target.absPath, "utf8") : null;
    if (current === target.content) continue;
    drifted.push(target.relPath);
    if (!checkOnly) {
      writeAtomic(target.absPath, target.content);
    }
  }

  return { expected, drifted };
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const { expected, drifted } = syncGeneratedSurfaces(ROOT, { checkOnly });

  if (checkOnly) {
    if (drifted.length > 0) {
      console.error(
        `Generated surfaces out of date: ${drifted.join(", ")}. Run \`npm run gen:surfaces\`.`,
      );
      process.exit(1);
    }
    console.log(`Generated surfaces up to date (${expected.length} files).`);
    return;
  }

  if (drifted.length === 0) {
    console.log(`Generated surfaces unchanged (${expected.length} files).`);
    return;
  }
  console.log(`Updated generated surfaces: ${drifted.join(", ")}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
