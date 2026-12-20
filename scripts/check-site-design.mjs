import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const rootArg = args.indexOf("--root");
const ROOT = path.resolve(
  rootArg === -1
    ? path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
    : args[rootArg + 1],
);
const SITE = path.join(ROOT, "site");
const CSS_PATH = path.join(SITE, "app", "globals.css");
const DOC_PATH = path.join(SITE, "DESIGN.md");
const SECTION_PATH = path.join(SITE, "components", "section.tsx");
const STYLEX_SHADOWS_PATH = path.join(SITE, "styles", "shadows.stylex.ts");
const SHARED_STYLE_PATH = path.join(SITE, "styles", "shared.ts");
const PRERENDER_PATH = path.join(SITE, "scripts", "prerender.mjs");
const INDEX_HTML_PATH = path.join(SITE, "index.html");
const VITE_CONFIG_PATH = path.join(SITE, "vite.config.ts");
const SITE_PACKAGE_PATH = path.join(SITE, "package.json");
const BUN_LOCK_PATH = path.join(SITE, "bun.lock");
const BASELINE_PATH = path.join(ROOT, "scripts", "baselines", "site-design-baseline.json");
const BOOTSTRAP = args.includes("--bootstrap");
const SCAN_DIRS = [
  path.join(SITE, "app"),
  path.join(SITE, "components"),
  path.join(SITE, "styles"),
];

const RAW_COLOR =
  /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|(?=[0-9]*[a-f])[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[\d.][^)]*\)/gi;
const SECTION_TITLE_SIZE = /clamp\(1\.875rem, 3\.4vw, 2\.625rem\)/;
const STYLEX_BORDER_SHORTHAND = /^\s*border(?:Top|Right|Bottom|Left|Block|Inline)?\s*:/;
const SPACING_PROPERTIES = [
  "margin",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "marginInline",
  "marginBlock",
  "padding",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "paddingInline",
  "paddingBlock",
  "gap",
  "rowGap",
  "columnGap",
  "scrollMargin",
  "scrollMarginTop",
  "scrollMarginRight",
  "scrollMarginBottom",
  "scrollMarginLeft",
  "scrollPadding",
  "scrollPaddingTop",
  "scrollPaddingRight",
  "scrollPaddingBottom",
  "scrollPaddingLeft",
  "inset",
  "insetInline",
  "insetBlock",
  "top",
  "right",
  "bottom",
  "left",
];
const ALLOWED_CSS_SHADOW_VARS = new Set([
  "--shadow-ink",
  "--shadow-edge",
  "--shadow-brand",
  "--shadow-neutral",
  "--shadow-lit",
  "--shadow-edge-weight",
  "--shadow-drop-weight",
  "--shadow-glow-weight",
  "--shadow-header-weight",
  "--shadow-menu-weight",
  "--shadow-menu-near",
  "--shadow-menu-lit",
]);
const CSS_SPACING_DECL =
  /^(?:margin|padding|scroll-margin|scroll-padding)(?:-[a-z-]+)?\s*:|^(?:row-|column-)?gap\s*:/;
const CSS_RAW_SPACING_VALUE = /(?:^|[\s,(])-?(?:0\.[0-9]+|[1-9][0-9]*(?:\.[0-9]+)?)(?:px|rem)\b/;
const STOCK_FONT_SIZES = new Set([
  "0.625rem",
  "0.6875rem",
  "0.75rem",
  "0.8125rem",
  "0.875rem",
  "0.9375rem",
  "1rem",
  "1.0625rem",
  "1.125rem",
  "1.25rem",
  "1.5rem",
  "2rem",
]);
const STOCK_LINE_HEIGHTS = new Set(["1", "1.12", "1.375", "1.4"]);
const REQUIRED_PINS = {
  vite: "8.4.4",
  react: "19.3.1",
  "react-dom": "19.3.1",
  "babel-plugin-react-compiler": "1.0.0",
  "@tanstack/react-router": "1.171.0",
  "@tanstack/router-plugin": "1.170.1",
  "@stylexjs/stylex": "0.19.2",
  "@stylexjs/unplugin": "0.19.2",
  "@tanstack/redact": "0.3.1",
  typescript: "7.1.2",
  "web-vitals": "6.2.3",
  "@vercel/analytics": "2.0.1",
};

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(full);
    return /\.(tsx|ts|css)$/.test(entry.name) ? [full] : [];
  });
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function globalPattern(pattern) {
  return new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
}

function matchAll(file, text, pattern) {
  return [...text.matchAll(globalPattern(pattern))].map((m) => ({
    file,
    line: lineAt(text, m.index),
    match: m[0],
  }));
}

function stringLiterals(text) {
  return [...text.matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g)].map(
    (m) => ({
      index: m.index,
      body: m[0].slice(1, -1).replace(/\$\{[^}]*\}/g, " "),
    }),
  );
}

function readStringAt(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let index = start + 1;
  let value = "";
  let dynamic = false;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\\") {
      value += text[index + 1] ?? "";
      index += 2;
      continue;
    }
    if (ch === quote) return { value, end: index + 1, dynamic };
    if (quote === "`" && ch === "$" && text[index + 1] === "{") {
      let depth = 1;
      index += 2;
      while (index < text.length && depth > 0) {
        if (text[index] === "{") depth++;
        else if (text[index] === "}") depth--;
        index++;
      }
      dynamic = true;
      value += " ";
      continue;
    }
    value += ch;
    index++;
  }
  return null;
}

function findClosingBrace(text, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index++) {
    const ch = text[index];
    if (ch === '"' || ch === "'" || ch === "`") {
      const string = readStringAt(text, index);
      if (string === null) return -1;
      index = string.end - 1;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function stylexPropertyValues(text, property) {
  const results = [];
  const propertyPattern = new RegExp(`\\b${property}\\s*:\\s*`, "g");
  let match;
  while ((match = propertyPattern.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    const line = lineAt(text, match.index);
    const direct = readStringAt(text, valueStart);
    if (direct !== null) {
      if (!direct.dynamic) results.push({ line, value: direct.value });
      propertyPattern.lastIndex = Math.max(propertyPattern.lastIndex, direct.end);
      continue;
    }
    if (text[valueStart] !== "{") continue;
    const end = findClosingBrace(text, valueStart);
    if (end === -1) continue;
    const body = text.slice(valueStart + 1, end);
    const valuePattern =
      /(?:"(?<qkey>(?:[^"\\]|\\.)*)"|'(?<skey>(?:[^'\\]|\\.)*)'|(?<ukey>[A-Za-z_$][\w$]*))\s*:\s*(?:"(?<qval>(?:[^"\\]|\\.)*)"|'(?<sval>(?:[^'\\]|\\.)*)'|`(?<tval>[^`$]*)`)/g;
    let valueMatch;
    while ((valueMatch = valuePattern.exec(body)) !== null) {
      const key = valueMatch.groups.qkey ?? valueMatch.groups.skey ?? valueMatch.groups.ukey;
      if (!key || (key !== "default" && !key.startsWith("@") && !key.startsWith(":"))) continue;
      const value = valueMatch.groups.qval ?? valueMatch.groups.sval ?? valueMatch.groups.tval;
      if (typeof value === "string") results.push({ line, value });
    }
    propertyPattern.lastIndex = Math.max(propertyPattern.lastIndex, end + 1);
  }
  return results;
}

function layerDeclaration(declarations, layer, property, value, selectorPattern) {
  return declarations.some((declaration) => {
    if (declaration.stack[0] !== layer) return false;
    if (!new RegExp(`^${property}\\s*:\\s*${value}(?:\\s|$)`, "i").test(declaration.text)) {
      return false;
    }
    return declaration.stack
      .slice(1)
      .some((prelude) => prelude.split(",").some((part) => selectorPattern.test(part.trim())));
  });
}

function jsxOpeningTags(text) {
  const tags = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "<") continue;
    const nameMatch = /^[A-Za-z][A-Za-z0-9]*/.exec(text.slice(i + 1));
    if (!nameMatch) continue;
    const name = nameMatch[0];
    let depth = 0;
    let quote = null;
    let end = -1;
    for (let j = i + 1 + name.length; j < text.length; j++) {
      const ch = text[j];
      if (quote !== null) {
        if (ch === "\\") j++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
      } else if (ch === ">" && depth === 0) {
        end = j;
        break;
      }
    }
    if (end === -1) continue;
    tags.push({ name, attrs: text.slice(i + 1 + name.length, end), index: i });
    i = end;
  }
  return tags;
}

function parseCss(text) {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  const blocks = [];
  const declarations = [];
  const stack = [];
  let start = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch !== "{" && ch !== "}" && ch !== ";") continue;
    const chunk = clean.slice(start, i);
    const at = start + chunk.length - chunk.trimStart().length;
    if (ch === "{") {
      const prelude = chunk.trim();
      blocks.push({ prelude, stack: [...stack], line: lineAt(clean, at) });
      stack.push(prelude);
    } else {
      if (chunk.trim()) declarations.push({ text: chunk.trim(), stack: [...stack], index: at });
      if (ch === "}") stack.pop();
    }
    start = i + 1;
  }
  return { blocks, declarations };
}

function rootTokens(css) {
  const tokens = [];
  for (const declaration of css.declarations) {
    if (declaration.stack[0] !== ":root") continue;
    const name = /^(--[a-z0-9-]+)\s*:/.exec(declaration.text)?.[1];
    if (name && !tokens.includes(name)) tokens.push(name);
  }
  return tokens;
}

function headingSlug(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function splitTableRow(line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|")) row = row.slice(0, -1);
  return row.split("|").map((cell) => cell.trim());
}

function markdownTables(text) {
  const lines = text.split("\n");
  const tables = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^\s*\|/.test(lines[i]) || !/^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) continue;
    const rows = [];
    let j = i + 2;
    while (j < lines.length && /^\s*\|/.test(lines[j])) {
      rows.push({ cells: splitTableRow(lines[j]), line: j + 1 });
      j++;
    }
    tables.push({ header: splitTableRow(lines[i]), rows, line: i + 1 });
    i = j - 1;
  }
  return tables;
}

function isRecipeCandidate(value) {
  if (!/^[a-z]/.test(value)) return false;
  const tokens = value.split(/\s+/);
  if (tokens.some((token) => /^[a-z-]+\(/.test(token))) return false;
  if (tokens.length >= 2) return true;
  return /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/.test(value);
}

function isWashShadowInk(declaration) {
  return (
    /^--shadow-ink\s*:/.test(declaration.text) &&
    declaration.stack.some((entry) =>
      /^\.wash (?:\*|:is\()/.test(entry.replace(/\s+/g, " ").trim()),
    )
  );
}

function collect() {
  const files = SCAN_DIRS.flatMap(walk).map((file) => ({
    file: path.relative(ROOT, file),
    text: fs.readFileSync(file, "utf8"),
  }));
  const tsx = files.filter((f) => f.file.endsWith(".tsx"));
  const allTs = files.filter((f) => f.file.endsWith(".ts") || f.file.endsWith(".tsx"));
  const cssText = fs.readFileSync(CSS_PATH, "utf8");
  const cssFile = path.relative(ROOT, CSS_PATH);
  const css = parseCss(cssText);
  const tokens = rootTokens(css);
  const tokenSet = new Set(tokens);
  const colorNames = new Set(tokens.filter((t) => t.startsWith("--color-")).map((t) => t.slice(2)));
  const globalClasses = new Set(
    css.blocks.flatMap((b) => [...b.prelude.matchAll(/\.([a-z][\w-]*)/g)].map((m) => m[1])),
  );
  const cssHit = (d, m) => ({
    file: cssFile,
    line: lineAt(cssText, d.index + m.index),
    match: m[0],
  });
  const outside = (...roots) => css.declarations.filter((d) => !roots.includes(d.stack[0]));
  const inTs = (pattern, filter = () => true) =>
    allTs.filter(filter).flatMap(({ file, text }) => matchAll(file, text, pattern));
  const inDecls = (decls, pattern) =>
    decls.flatMap((d) => [...d.text.matchAll(globalPattern(pattern))].map((m) => cssHit(d, m)));
  const isShadowsFile = (file) => path.join(ROOT, file) === STYLEX_SHADOWS_PATH;
  const isSharedFile = (file) => path.join(ROOT, file) === SHARED_STYLE_PATH;

  const doc = fs.readFileSync(DOC_PATH, "utf8");
  const docFile = path.relative(ROOT, DOC_PATH);
  const docParity = [
    ...tokens
      .filter((t) => !new RegExp(`${t}(?![\\w-])`).test(doc))
      .map((t) => ({ file: docFile, line: 0, match: `${t} is in :root but not documented` })),
    ...[...doc.matchAll(/--color-([a-z][a-z0-9-]*[a-z0-9])\b/g)]
      .filter((m) => !colorNames.has(`color-${m[1]}`))
      .map((m) => ({
        file: docFile,
        line: lineAt(doc, m.index),
        match: `${m[0]} is not in :root`,
      })),
  ];
  const docLines = doc.split("\n");
  const tables = markdownTables(doc);
  const contentsStart = docLines.findIndex((line) => /^##\s+Contents\s*$/.test(line));
  const contentsItems = [];
  if (contentsStart !== -1) {
    for (let i = contentsStart + 1; i < docLines.length; i++) {
      if (/^##\s+/.test(docLines[i])) break;
      const item = /^\s*\d+\.\s+\[([^\]]+)\]\(#([^)]+)\)\s*$/.exec(docLines[i]);
      if (item) contentsItems.push({ text: item[1], href: item[2], line: i + 1 });
    }
  }
  const docHeadings = docLines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /^##\s+/.test(line) && !/^##\s+Contents\s*$/.test(line))
    .map(({ line, index }) => ({
      text: line.replace(/^##\s+/, "").trim(),
      href: headingSlug(line.replace(/^##\s+/, "").trim()),
      line: index + 1,
    }));
  const contentsOrder = [];
  for (let i = 0; i < Math.max(contentsItems.length, docHeadings.length); i++) {
    const item = contentsItems[i];
    const heading = docHeadings[i];
    if (item && heading && item.text === heading.text && item.href === heading.href) continue;
    contentsOrder.push({
      file: docFile,
      line: item?.line ?? heading?.line ?? 0,
      match: `entry ${i + 1} is ${item ? `\`${item.text}\`` : "missing"}; heading is ${heading ? `\`${heading.text}\`` : "missing"}`,
    });
  }
  const tokenColumns = tables
    .filter((table) => table.header[0]?.toLowerCase() === "token")
    .flatMap((table) => {
      const header = table.header.map((cell) => cell.toLowerCase());
      const expected = ["token", "value", "purpose"];
      if (header.length === expected.length && header.every((cell, i) => cell === expected[i]))
        return [];
      return [
        {
          file: docFile,
          line: table.line,
          match: `header is \`${table.header.join(" | ")}\`, not \`Token | Value | Purpose\``,
        },
      ];
    });
  const sourceTexts = files.map((file) => file.text).concat(cssText);
  const recipeHits = tables
    .filter((table) => table.header.some((cell) => cell.toLowerCase() === "recipe"))
    .flatMap((table) => {
      const recipeIndex = table.header.findIndex((cell) => cell.toLowerCase() === "recipe");
      return table.rows.flatMap((row) =>
        [...(row.cells[recipeIndex] ?? "").matchAll(/`([^`]+)`/g)].flatMap((m) => {
          const recipe = m[1].trim();
          if (!isRecipeCandidate(recipe)) return [];
          if (sourceTexts.some((text) => text.includes(recipe))) return [];
          return [
            {
              file: docFile,
              line: row.line,
              match: `\`${recipe}\` does not appear verbatim in site source`,
            },
          ];
        }),
      );
    });
  const cssLines = cssText.split("\n");
  const tokenRoleComments = css.declarations
    .filter((d) => d.stack[0] === ":root")
    .flatMap((d) => {
      const name = /^(--[a-z0-9-]+)\s*:/.exec(d.text)?.[1];
      if (!name || !/^--(?:color|text|leading|tracking|radius|spacing|font)-/.test(name)) return [];
      const index = lineAt(cssText, d.index) - 1;
      const line = cssLines[index] ?? "";
      const previous = (cssLines[index - 1] ?? "").trim();
      const commented =
        line.includes("/*") ||
        (!previous.startsWith("--") &&
          (previous.startsWith("/*") || previous.startsWith("*") || previous.endsWith("*/")));
      if (commented) return [];
      return [{ file: cssFile, line: index + 1, match: `${name} has no role comment` }];
    });

  const packageJson = JSON.parse(fs.readFileSync(SITE_PACKAGE_PATH, "utf8"));
  const deps = { ...packageJson.dependencies, ...packageJson.devDependencies };
  const viteConfig = fs.readFileSync(VITE_CONFIG_PATH, "utf8");
  const viteFile = path.relative(ROOT, VITE_CONFIG_PATH);

  const stackPins = [
    ...Object.entries(REQUIRED_PINS).flatMap(([name, version]) =>
      deps[name] === version
        ? []
        : [
            {
              file: path.relative(ROOT, SITE_PACKAGE_PATH),
              line: 0,
              match: `${name} is ${deps[name] ?? "missing"}, expected ${version}`,
            },
          ],
    ),
    ...["tailwindcss", "@tailwindcss/vite", "@tailwindcss/postcss"].flatMap((name) =>
      name in deps
        ? [{ file: path.relative(ROOT, SITE_PACKAGE_PATH), line: 0, match: `${name} is installed` }]
        : [],
    ),
    ...(typeof packageJson.packageManager === "string" &&
    packageJson.packageManager.startsWith("bun@1.5.0-canary")
      ? []
      : [
          {
            file: path.relative(ROOT, SITE_PACKAGE_PATH),
            line: 0,
            match: "packageManager is not Bun canary 1.5.0",
          },
        ]),
    ...(packageJson.workspaces === undefined
      ? []
      : [{ file: path.relative(ROOT, SITE_PACKAGE_PATH), line: 0, match: "workspaces is set" }]),
    ...(packageJson.type === "module"
      ? []
      : [{ file: path.relative(ROOT, SITE_PACKAGE_PATH), line: 0, match: 'type is not "module"' }]),
  ];
  const orderedMarkers = [
    "tanstackRouter({",
    "stylex.vite({",
    "react(),",
    "babel({ presets: [reactCompilerPreset()] })",
    '...(renderer === "redact" ? [redact()] : []),',
  ];
  const requiredMarkers = [
    ...orderedMarkers,
    "@tanstack/redact/vite",
    'process.env.SITE_RENDERER === "react-dom" ? "react-dom" : "redact"',
  ];
  const markerPositions = requiredMarkers.map((marker) => viteConfig.indexOf(marker));
  const orderedPositions = orderedMarkers.map((marker) => viteConfig.indexOf(marker));
  const rendererBuild = [
    ...requiredMarkers.flatMap((marker, i) =>
      markerPositions[i] === -1 ? [{ file: viteFile, line: 0, match: `missing ${marker}` }] : [],
    ),
    ...(orderedPositions.every((p) => p === -1) ||
    orderedPositions.every((p, i) => i === 0 || p > orderedPositions[i - 1])
      ? []
      : [
          {
            file: viteFile,
            line: 0,
            match: "plugin order is not Router, StyleX, React, Babel, Redact",
          },
        ]),
    ...(viteConfig.includes("__SITE_RENDERER__")
      ? []
      : [{ file: viteFile, line: 0, match: "__SITE_RENDERER__ is not defined" }]),
  ];
  const styleExtraction = [
    ...(viteConfig.includes("runtimeInjection: false")
      ? []
      : [{ file: viteFile, line: 0, match: "StyleX runtimeInjection is not false" }]),
    ...(viteConfig.includes("useCSSLayers: true")
      ? []
      : [{ file: viteFile, line: 0, match: "StyleX useCSSLayers is not true" }]),
    ...(inTs(/\bstylex\.props\(/).length > 0
      ? [{ file: viteFile, line: 0, match: "stylex.props found; use sx()" }]
      : []),
  ];
  const bunLock = [
    ...(fs.existsSync(BUN_LOCK_PATH)
      ? []
      : [{ file: path.relative(ROOT, BUN_LOCK_PATH), line: 0, match: "site/bun.lock is missing" }]),
    ...(fs.existsSync(path.join(SITE, "package-lock.json"))
      ? [{ file: "site/package-lock.json", line: 0, match: "site must not have package-lock.json" }]
      : []),
  ];
  const globalClassLiteral = tsx.flatMap(({ file, text }) => {
    const hits = [];
    for (const tag of jsxOpeningTags(text)) {
      for (const match of tag.attrs.matchAll(
        /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`$]*)`\})/g,
      )) {
        const body = match[1] ?? match[2] ?? match[3] ?? "";
        for (const token of body.split(/\s+/).filter(Boolean)) {
          if (!globalClasses.has(token)) {
            hits.push({
              file,
              line: lineAt(text, tag.index),
              match: `${token} is not a class in globals.css`,
            });
          }
        }
      }
    }
    for (const call of text.matchAll(/\bcx\(\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`)/g)) {
      const body = call[1] ?? call[2] ?? call[3] ?? "";
      for (const token of body.split(/\s+/).filter(Boolean)) {
        if (!globalClasses.has(token)) {
          hits.push({
            file,
            line: lineAt(text, call.index),
            match: `${token} is not a class in globals.css`,
          });
        }
      }
    }
    return hits;
  });
  const sxString = inTs(/\bsx\(\s*["'`]/);
  const borderShorthand = allTs.flatMap(({ file, text }) =>
    text
      .split("\n")
      .flatMap((line, index) =>
        STYLEX_BORDER_SHORTHAND.test(line) ? [{ file, line: index + 1, match: line.trim() }] : [],
      ),
  );
  const stylexImport = inTs(
    /from\s+["'](@\/[^"']*\.stylex(?:\.ts)?|\.{0,2}\/[^"']*\.stylex\.ts)["']/,
  );
  const rawBoxShadow = allTs.flatMap(({ file, text }) =>
    stylexPropertyValues(text, "boxShadow").flatMap(({ line, value }) => {
      if (value.includes("var(--color-") || value.includes("shadows.")) return [];
      return [{ file, line, match: `boxShadow: ${value}` }];
    }),
  );
  const lineHeightPrecision = allTs.flatMap(({ file, text }) =>
    stylexPropertyValues(text, "lineHeight").flatMap(({ line, value }) => {
      if (
        value.startsWith("var(--leading-") ||
        STOCK_LINE_HEIGHTS.has(value) ||
        /^\d+$/.test(value)
      )
        return [];
      return [{ file, line, match: `lineHeight: ${value}` }];
    }),
  );
  const nonTokenSpacing = allTs.flatMap(({ file, text }) =>
    SPACING_PROPERTIES.flatMap((property) =>
      stylexPropertyValues(text, property).flatMap(({ line, value }) => {
        const allowed =
          value === "0" ||
          value === "auto" ||
          value === "none" ||
          value.includes("var(--spacing-") ||
          (isSharedFile(file) && property === "margin" && value === "-1px");
        if (allowed) return [];
        return [{ file, line, match: `${property}: ${value}` }];
      }),
    ),
  );
  const cssRawSpacing = outside(":root").flatMap((d) => {
    if (!CSS_SPACING_DECL.test(d.text)) return [];
    if (d.stack.some((s) => /optgroup|::file-selector-button/.test(s))) return [];
    const value = d.text.slice(d.text.indexOf(":") + 1);
    if (!CSS_RAW_SPACING_VALUE.test(value)) return [];
    return [{ file: cssFile, line: lineAt(cssText, d.index), match: d.text }];
  });
  const arbitraryTypeSize = allTs.flatMap(({ file, text }) =>
    stylexPropertyValues(text, "fontSize").flatMap(({ line, value }) => {
      if (
        value.startsWith("var(--text-") ||
        value.startsWith("clamp(") ||
        STOCK_FONT_SIZES.has(value)
      )
        return [];
      return [{ file, line, match: `fontSize: ${value}` }];
    }),
  );
  const arbitraryValue = tsx.flatMap(({ file, text }) =>
    [...text.matchAll(/className\s*=\s*"([^"]*)"/g)].flatMap((m) =>
      m[1]
        .split(/\s+/)
        .filter((token) => token.includes("[") || token.includes("!"))
        .map((token) => ({
          file,
          line: lineAt(text, m.index),
          match: token,
        })),
    ),
  );
  const transitionAll = [
    ...inTs(/\btransition(?:Property)?:\s*["']all["']/),
    ...inDecls(css.declarations, /^transition(?:-property)?\s*:\s*all\b/),
  ];
  const hoverUnguarded = [
    ...css.blocks
      .filter(
        (b) => b.prelude.includes(":hover") && !b.stack.some((s) => /\(hover:\s*hover\)/.test(s)),
      )
      .map((b) => ({ file: cssFile, line: b.line, match: b.prelude })),
    ...allTs.flatMap(({ file, text }) => {
      const lines = text.split("\n");
      return lines.flatMap((line, index) => {
        if (!line.includes('":hover"')) return [];
        const window = lines.slice(Math.max(0, index - 8), index + 1).join("\n");
        return window.includes("@media (hover: hover)")
          ? []
          : [{ file, line: index + 1, match: line.trim() }];
      });
    }),
  ];
  const cardDefinitions = css.blocks.filter((b) => /^\.card\b/.test(b.prelude));
  const chipDefinitions = css.blocks.filter((b) => /^\.chip\b/.test(b.prelude));
  const sectionTitleClone = inTs(
    SECTION_TITLE_SIZE,
    ({ file }) => path.join(ROOT, file) !== SECTION_PATH,
  );
  const forbiddenBreak = [
    ...inDecls(css.declarations, /^(?:word-break\s*:\s*break-all|line-break\s*:\s*anywhere)\b/i),
    ...inTs(/(?:wordBreak|lineBreak)\s*:\s*["'](?:break-all|anywhere)["']/),
    ...tsx.flatMap(({ file, text }) =>
      stringLiterals(text)
        .filter((l) => /\b(?:break-all|wrap-anywhere)\b/.test(l.body))
        .flatMap((l) =>
          /\bbreak-all\b/.test(l.body)
            ? [{ file, line: lineAt(text, l.index), match: "break-all" }]
            : [],
        ),
    ),
  ];
  const headingBalance = ["h1", "h2", "h3", "h4", "h5", "h6"]
    .filter(
      (tag) =>
        !layerDeclaration(
          css.declarations,
          "@layer base",
          "text-wrap",
          "balance",
          new RegExp(`^${tag}$`),
        ),
    )
    .map((tag) => ({
      file: cssFile,
      line: 0,
      match: `${tag} is missing text-wrap: balance in @layer base`,
    }));
  const paragraphPretty = ["p", "li", "dd", "dt", "figcaption"]
    .filter(
      (tag) =>
        !layerDeclaration(
          css.declarations,
          "@layer base",
          "text-wrap",
          "pretty",
          new RegExp(`^${tag}$`),
        ),
    )
    .map((tag) => ({
      file: cssFile,
      line: 0,
      match: `${tag} is missing text-wrap: pretty in @layer base`,
    }));
  const headingWrapOverride = tsx.flatMap(({ file, text }) =>
    jsxOpeningTags(text).flatMap((tag) => {
      if (!/^h[1-6]$/.test(tag.name)) return [];
      const style = /\btextWrap\s*:\s*["'](?:wrap|nowrap|pretty)["']/.test(tag.attrs);
      const classOverride =
        /\bclassName\s*=\s*"[^"]*\b(?:text-wrap|text-nowrap|text-pretty|whitespace-nowrap)\b/.test(
          tag.attrs,
        );
      if (!style && !classOverride) return [];
      return [
        {
          file,
          line: lineAt(text, tag.index),
          match: `<${tag.name}> text-wrap override`,
        },
      ];
    }),
  );
  const truncateTooltip = tsx.flatMap(({ file, text }) =>
    jsxOpeningTags(text).flatMap((tag) => {
      if (tag.name === "TruncatedText") return [];
      if (!tag.attrs.includes("shared.truncate")) return [];
      return [
        {
          file,
          line: lineAt(text, tag.index),
          match: `<${tag.name}> shared.truncate must use TruncatedText`,
        },
      ];
    }),
  );
  const numericStability = [
    [
      "table tabular-nums",
      layerDeclaration(
        css.declarations,
        "@layer base",
        "font-variant-numeric",
        "tabular-nums",
        /^table$/,
      ),
    ],
    [
      "table geometricPrecision",
      layerDeclaration(
        css.declarations,
        "@layer base",
        "text-rendering",
        "geometricPrecision",
        /^table$/,
      ),
    ],
    [
      ".tabular tabular-nums",
      layerDeclaration(
        css.declarations,
        "@layer utilities",
        "font-variant-numeric",
        "tabular-nums",
        /^\.tabular$/,
      ),
    ],
    [
      ".tabular geometricPrecision",
      layerDeclaration(
        css.declarations,
        "@layer utilities",
        "text-rendering",
        "geometricPrecision",
        /^\.tabular$/,
      ),
    ],
  ]
    .filter(([, present]) => !present)
    .map(([label]) => ({ file: cssFile, line: 0, match: `${label} is missing` }));
  const zhRules = [
    [
      "text-autospace: normal",
      layerDeclaration(
        css.declarations,
        "@layer base",
        "text-autospace",
        "normal",
        /^:lang\(zh\)$/,
      ),
    ],
    [
      "text-spacing-trim: trim-start",
      layerDeclaration(
        css.declarations,
        "@layer base",
        "text-spacing-trim",
        "trim-start",
        /^:lang\(zh\)$/,
      ),
    ],
    [
      "Chinese paragraph justify",
      layerDeclaration(css.declarations, "@layer base", "text-align", "justify", /^:lang\(zh\)/),
    ],
    [
      "Chinese paragraph measure",
      layerDeclaration(css.declarations, "@layer base", "max-width", "26em", /^:lang\(zh\)/),
    ],
  ]
    .filter(([, present]) => !present)
    .map(([label]) => ({ file: cssFile, line: 0, match: `${label} is missing` }));
  const htmlLang = [PRERENDER_PATH, INDEX_HTML_PATH].flatMap((filePath) => {
    const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
    if (/<html\b[^>]*\blang="en"/.test(text)) return [];
    return [
      {
        file: path.relative(ROOT, filePath),
        line: 0,
        match: "html lang is not en",
      },
    ];
  });

  return {
    "palette-reset": [
      ...matchAll(cssFile, cssText, /@import\s+["']tailwindcss["']|@apply\b|@theme\b/),
      ...(tokenSet.has("--color-surface") && tokenSet.has("--color-text")
        ? []
        : [{ file: cssFile, line: 0, match: "semantic colour tokens are missing from :root" }]),
    ],
    "undefined-color-token": [
      ...inTs(/var\(--color-[a-z0-9-]+\)/).filter((h) => !colorNames.has(h.match.slice(6, -1))),
      ...inDecls(css.declarations, /var\(--color-[a-z0-9-]+\)/).filter(
        (h) => !colorNames.has(h.match.slice(6, -1)),
      ),
    ],
    "raw-color": [...inTs(RAW_COLOR), ...inDecls(outside(":root"), RAW_COLOR)],
    "primitive-read": [
      ...inTs(/--palette-/, ({ file }) => !isShadowsFile(file)),
      ...inDecls(
        outside(":root").filter((d) => !isWashShadowInk(d)),
        /var\(--palette-[a-z0-9-]+\)/,
      ),
    ],
    "spacing-primitive-read": [
      ...inTs(/--space-(?:0|[1-9][0-9]*)\b/),
      ...inDecls(outside(":root"), /var\(--space-(?:0|[1-9][0-9]*)\)/),
    ],
    "non-token-spacing": nonTokenSpacing,
    "css-raw-spacing": cssRawSpacing,
    "shadow-var": [
      ...inTs(/var\(--shadow-/, ({ file }) => !isShadowsFile(file)),
      ...outside(":root", "@theme").flatMap((declaration) =>
        [...declaration.text.matchAll(/var\((--shadow-[a-z0-9-]+)\)/g)]
          .filter((match) => !ALLOWED_CSS_SHADOW_VARS.has(match[1]))
          .map((match) => cssHit(declaration, match)),
      ),
    ],
    "arbitrary-type-size": arbitraryTypeSize,
    "arbitrary-value": arbitraryValue,
    "transition-all": transitionAll,
    "hover-unguarded": hoverUnguarded,
    "card-clone":
      cardDefinitions.length === 1
        ? []
        : [{ file: cssFile, line: 0, match: `.card is defined ${cardDefinitions.length} times` }],
    "chip-clone":
      chipDefinitions.length === 1
        ? []
        : [{ file: cssFile, line: 0, match: `.chip is defined ${chipDefinitions.length} times` }],
    "section-title-clone": sectionTitleClone,
    "docs-token-parity": docParity,
    "docs-contents-order": contentsOrder,
    "docs-token-table-columns": tokenColumns,
    "docs-recipe-verbatim": recipeHits,
    "token-role-comment": tokenRoleComments,
    "forbidden-break": forbiddenBreak,
    "heading-balance": headingBalance,
    "paragraph-pretty": paragraphPretty,
    "heading-wrap-override": headingWrapOverride,
    "truncate-tooltip": truncateTooltip,
    "numeric-stability": numericStability,
    "zh-rules": zhRules,
    "html-lang": htmlLang,
    "stack-pins": stackPins,
    "renderer-build": rendererBuild,
    "style-extraction": styleExtraction,
    "bun-lock": bunLock,
    "global-class-literal": globalClassLiteral,
    "sx-string": sxString,
    "stylex-border-shorthand": borderShorthand,
    "stylex-import": stylexImport,
    "raw-box-shadow": rawBoxShadow,
    "line-height-precision": lineHeightPrecision,
  };
}

const HINTS = {
  "palette-reset":
    "Keep semantic colour tokens in :root without Tailwind imports, @apply, or @theme.",
  "undefined-color-token": "Use a `--color-*` token declared in :root, or add the token first.",
  "raw-color": "Add a `--palette-*` primitive and a semantic `--color-*` token, then use it.",
  "primitive-read":
    "Read a semantic `--color-*` token, not a `--palette-*` primitive (shadows.stylex.ts owns shadow recipes).",
  "spacing-primitive-read": "Read a semantic `--spacing-*` token, not a raw `--space-*` primitive.",
  "non-token-spacing":
    "Use a semantic `--spacing-*` token or 0/auto instead of a raw spacing literal in StyleX.",
  "css-raw-spacing":
    "Use a `var(--spacing-*)` token instead of a raw px or rem spacing literal in globals.css.",
  "shadow-var": "Use a `shadows.*` constant from styles/shadows.stylex.ts inside StyleX.",
  "arbitrary-type-size": "Use a stock size, a `--text-*` token, or a fluid clamp().",
  "arbitrary-value": "Do not put arbitrary bracket utilities in className literals.",
  "transition-all": "List the properties that change instead of all.",
  "hover-unguarded": "Wrap `:hover` in `@media (hover: hover)` so touch screens do not stick.",
  "card-clone": "Keep one `.card` definition in globals.css.",
  "chip-clone": "Keep one `.chip` definition in globals.css.",
  "section-title-clone": "Use `SectionTitle` or `SectionHeading` from components/section.tsx.",
  "docs-token-parity": "Document every :root token in site/DESIGN.md, and only name real tokens.",
  "docs-contents-order":
    "Reorder site/DESIGN.md Contents so each entry matches its `##` heading and anchor.",
  "docs-token-table-columns":
    "Give the token table the columns `Token | Value | Purpose` in that order.",
  "docs-recipe-verbatim": "Copy the recipe name from site source into site/DESIGN.md unchanged.",
  "token-role-comment":
    "Give the token a role comment on its line or the line above it in site/app/globals.css.",
  "forbidden-break":
    "Use overflow-wrap: anywhere instead of word-break: break-all or line-break: anywhere.",
  "heading-balance": "Keep text-wrap: balance on h1 through h6 in @layer base.",
  "paragraph-pretty":
    "Keep text-wrap: pretty on paragraphs, list items, and small blocks in @layer base.",
  "heading-wrap-override": "Do not override heading balance with wrap, pretty, or nowrap.",
  "truncate-tooltip": "Wrap truncating text in TruncatedText so it sets title only when cut.",
  "numeric-stability":
    "Keep tabular-nums and geometricPrecision on table cells and the .tabular utility.",
  "zh-rules": "Keep the :lang(zh) Chinese typography rules in site/app/globals.css.",
  "html-lang": 'Keep lang="en" on the prerender template and index.html.',
  "stack-pins":
    "Keep the pinned Redact stack versions in site/package.json (Bun canary, no Tailwind).",
  "renderer-build":
    "Register Router, StyleX, react(), Babel with reactCompilerPreset, then redact(), keeping the React DOM switch.",
  "style-extraction":
    "Keep StyleX extraction on (runtimeInjection false, useCSSLayers true) and use sx().",
  "bun-lock": "Keep site/bun.lock, remove site/package-lock.json, and pin Bun canary.",
  "global-class-literal":
    "Reference a class defined in globals.css, or move the style into StyleX.",
  "sx-string": "Pass a StyleX style to sx(), not a class string; use cx() for global classes.",
  "stylex-border-shorthand":
    "Use borderWidth, borderStyle, and borderColor longhands; StyleX drops border shorthands.",
  "stylex-import": "Import .stylex files by relative path without an extension.",
  "raw-box-shadow":
    "Use a shadows.* constant for elevation, or a semantic colour variable for a hairline.",
  "line-height-precision":
    "Use a `--leading-*` token or one of the stock line heights to avoid calc rounding drift.",
};

const hits = collect();

if (BOOTSTRAP) {
  if (process.env.CI === "true") {
    console.error(
      "Refusing --bootstrap under CI=true. Baselines only shrink after landing, never grow in CI.",
    );
    process.exit(1);
  }
  const baseline = {};
  for (const [id, list] of Object.entries(hits)) baseline[id] = { count: list.length };
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`Baseline bootstrapped at ${path.relative(ROOT, BASELINE_PATH)}.`);
  process.exit(0);
}

if (!fs.existsSync(BASELINE_PATH)) {
  console.error(
    `Missing ${path.relative(ROOT, BASELINE_PATH)}. Run: npm run check:site-design -- --bootstrap`,
  );
  process.exit(1);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
let failed = false;
for (const [id, list] of Object.entries(hits)) {
  const expected = baseline[id]?.count ?? 0;
  const actual = list.length;
  console.log(`  ${id}  ${actual} (baseline ${expected})  ${actual <= expected ? "ok" : "FAIL"}`);
  if (actual <= expected) continue;
  failed = true;
  console.log(`FAIL ${id} +${actual - expected} (baseline ${expected})`);
  for (const hit of list) console.log(`    ${hit.file}:${hit.line}  ${hit.match}`);
  console.log(`  ${HINTS[id]}`);
}
if (failed) process.exit(1);
console.log("Site design check passed.");
