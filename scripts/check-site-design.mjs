import fs from "node:fs";
import { createRequire } from "node:module";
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
const ROOT_SOURCE_PATH = path.join(SITE, "app", "__root.tsx");
const BASELINE_PATH = path.join(ROOT, "scripts", "baselines", "site-design-baseline.json");
const BOOTSTRAP = args.includes("--bootstrap");
const SCAN_DIRS = [path.join(SITE, "app"), path.join(SITE, "components")];

const RAW_COLOR =
  /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|(?=[0-9]*[a-f])[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[\d.][^)]*\)/gi;
const COLOR_UTILITY =
  /^-?(?:bg|text|border(?:-[xytblrse])?|ring(?:-offset)?|outline|divide|fill|stroke|from|via|to|decoration|caret|accent|placeholder|shadow|inset-shadow|inset-ring)-[a-z][a-z0-9-]*(?:\/\d+)?$/;
const SECTION_TITLE_SIZE = /text-\[clamp\(1\.875rem,3\.4vw,2\.625rem\)\]/;
const CARD_RECIPE = ["rounded-lg", "bg-surface", "shadow-card"];
const CHIP_RECIPE = ["rounded-xs", "bg-surface-raised", "px-inline", "py-hair", "shadow-ring"];
const SPACING_UTILITY =
  /^-?(?:scroll-[mp](?:[xytrblse])?|[mp](?:[xytrblse])?|gap-[xy]|gap|space-[xy]|inset-[xy]|inset|top|right|bottom|left)-(.+)$/;
const NON_TOKEN_SPACING_VALUE = /^(?:(?:0\.[0-9]+|[1-9][0-9]*(?:\.[0-9]+)?)|px|\[[^\]]+\])$/;
const CSS_SPACING_DECL =
  /^(?:margin|padding|scroll-margin|scroll-padding)(?:-[a-z-]+)?\s*:|^(?:row-|column-)?gap\s*:/;
const CSS_RAW_SPACING_VALUE = /(?:^|[\s,(])-?(?:0\.[0-9]+|[1-9][0-9]*(?:\.[0-9]+)?)(?:px|rem)\b/;
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(full);
    return /\.(tsx|css)$/.test(entry.name) ? [full] : [];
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
  return [...text.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)].map((m) => ({
    index: m.index,
    body: m[0].slice(1, -1).replace(/\$\{[^}]*\}/g, " "),
  }));
}

function utilityOf(token) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i++) {
    if (token[i] === "[") depth++;
    else if (token[i] === "]") depth--;
    else if (token[i] === ":" && depth === 0) start = i + 1;
  }
  return token.slice(start).replace(/^!|!$/g, "");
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

function classTokens(attrs) {
  const tokens = [];
  for (const match of attrs.matchAll(
    /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\}|\{([^{}]*)\})/g,
  )) {
    const body = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
    for (const literal of body.matchAll(/["'`]([^"'`]*)["'`]/g)) {
      tokens.push(...literal[1].split(/\s+/));
    }
    tokens.push(
      ...body
        .replace(/\$\{[^}]*\}/g, " ")
        .replace(/["'`]/g, " ")
        .split(/\s+/),
    );
  }
  return tokens.filter(Boolean);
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

async function tailwindCompiler(css) {
  const require = createRequire(path.join(SITE, "package.json"));
  const entry = require.resolve("tailwindcss");
  const { compile } = require(entry);
  const pkgDir = path.join(path.dirname(entry), "..");
  return compile(css, {
    base: path.dirname(CSS_PATH),
    loadStylesheet: async (id, base) => {
      const file = id === "tailwindcss" ? path.join(pkgDir, "index.css") : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: fs.readFileSync(file, "utf8") };
    },
  });
}

async function unbuiltColorUtilities(css, componentClasses, tsxFiles) {
  const candidates = new Map();
  for (const { file, text } of tsxFiles) {
    for (const literal of stringLiterals(text)) {
      for (const m of literal.body.matchAll(/\S+/g)) {
        const utility = utilityOf(m[0]);
        const skip =
          !COLOR_UTILITY.test(utility) || componentClasses.has(utility) || candidates.has(utility);
        if (skip) continue;
        candidates.set(utility, { file, line: lineAt(text, literal.index), match: m[0] });
      }
    }
  }
  const compiler = await tailwindCompiler(css);
  let size = compiler.build([]).length;
  const hits = [];
  for (const [utility, hit] of candidates) {
    const next = compiler.build([utility]).length;
    if (next === size) hits.push(hit);
    size = next;
  }
  return hits;
}

function themeTokens(css) {
  const theme = css.declarations.filter((d) => d.stack[0] === "@theme");
  return theme
    .map((d) => /^(--[a-z0-9-]+)\s*:/.exec(d.text)?.[1])
    .filter((name) => name && !name.endsWith("-"));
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

async function collect() {
  const files = SCAN_DIRS.flatMap(walk).map((file) => ({
    file: path.relative(ROOT, file),
    text: fs.readFileSync(file, "utf8"),
  }));
  const tsx = files.filter((f) => f.file.endsWith(".tsx"));
  const cssText = fs.readFileSync(CSS_PATH, "utf8");
  const cssFile = path.relative(ROOT, CSS_PATH);
  const css = parseCss(cssText);
  const tokens = new Set(themeTokens(css));
  const componentClasses = new Set(
    css.blocks.flatMap((b) => [...b.prelude.matchAll(/\.([a-z][\w-]*)/g)].map((m) => m[1])),
  );
  const colorNames = new Set(
    [...tokens].filter((t) => t.startsWith("--color-")).map((t) => t.slice(8)),
  );
  const cssHit = (d, m) => ({
    file: cssFile,
    line: lineAt(cssText, d.index + m.index),
    match: m[0],
  });
  const outside = (...roots) => css.declarations.filter((d) => !roots.includes(d.stack[0]));
  const inTsx = (pattern, filter = () => true) =>
    tsx.filter(filter).flatMap(({ file, text }) => matchAll(file, text, pattern));
  const inDecls = (decls, pattern) =>
    decls.flatMap((d) => [...d.text.matchAll(globalPattern(pattern))].map((m) => cssHit(d, m)));
  const recipeClones = (recipe) =>
    tsx.flatMap(({ file, text }) =>
      stringLiterals(text)
        .filter((l) => {
          const set = new Set(l.body.split(/\s+/));
          return recipe.every((c) => set.has(c));
        })
        .map((l) => ({ file, line: lineAt(text, l.index), match: recipe.join(" ") })),
    );

  const doc = fs.readFileSync(DOC_PATH, "utf8");
  const docFile = path.relative(ROOT, DOC_PATH);
  const docParity = [
    ...[...tokens]
      .filter((t) => !new RegExp(`${t}(?![\\w-])`).test(doc))
      .map((t) => ({ file: docFile, line: 0, match: `${t} is in @theme but not documented` })),
    ...[...doc.matchAll(/--color-([a-z][a-z0-9-]*[a-z0-9])\b/g)]
      .filter((m) => !colorNames.has(m[1]))
      .map((m) => ({
        file: docFile,
        line: lineAt(doc, m.index),
        match: `${m[0]} is not in @theme`,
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
  const sourceTexts = files.map((file) => file.text);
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
    .filter((d) => d.stack[0] === "@theme")
    .flatMap((d) => {
      const name = /^(--[a-z0-9-]+)\s*:/.exec(d.text)?.[1];
      if (!name || name.endsWith("-")) return [];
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

  const forbiddenBreak = [
    ...inDecls(css.declarations, /^(?:word-break\s*:\s*break-all|line-break\s*:\s*anywhere)\b/i),
    ...tsx.flatMap(({ file, text }) => [
      ...stringLiterals(text).flatMap((literal) =>
        [...literal.body.matchAll(/\S+/g)].flatMap((m) =>
          utilityOf(m[0]) === "break-all"
            ? [{ file, line: lineAt(text, literal.index), match: m[0] }]
            : [],
        ),
      ),
      ...matchAll(file, text, /(?:wordBreak|lineBreak)\s*:\s*["'](?:break-all|anywhere)["']/g),
    ]),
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
      const tagTokens = classTokens(tag.attrs);
      const override = tagTokens.find((token) =>
        /^(?:text-wrap|text-nowrap|text-pretty|whitespace-nowrap)$/.test(utilityOf(token)),
      );
      const style = /\btextWrap\s*:\s*["'](?:wrap|nowrap|pretty)["']/.test(tag.attrs);
      if (override === undefined && !style) return [];
      return [
        {
          file,
          line: lineAt(text, tag.index),
          match: `<${tag.name}> ${override ?? "textWrap"}`,
        },
      ];
    }),
  );
  const truncateTooltip = tsx.flatMap(({ file, text }) =>
    jsxOpeningTags(text).flatMap((tag) => {
      const tagTokens = classTokens(tag.attrs);
      if (!tagTokens.some((token) => utilityOf(token) === "truncate")) return [];
      if (tag.name === "TruncatedText") return [];
      return [
        {
          file,
          line: lineAt(text, tag.index),
          match: `<${tag.name}> truncate must use TruncatedText`,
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
  const rootSource = tsx.find(({ file }) => path.join(ROOT, file) === ROOT_SOURCE_PATH);
  const htmlLang =
    rootSource && /<html\b[^>]*\blang="en"/.test(rootSource.text)
      ? []
      : [
          {
            file: rootSource?.file ?? path.relative(ROOT, ROOT_SOURCE_PATH),
            line: 0,
            match: "html lang is not en",
          },
        ];

  return {
    "palette-reset": css.declarations.some(
      (d) => d.stack[0] === "@theme" && /^--color-\*\s*:\s*initial$/.test(d.text),
    )
      ? []
      : [{ file: cssFile, line: 0, match: "@theme lost `--color-*: initial`" }],
    "undefined-color-token": [
      ...(await unbuiltColorUtilities(cssText, componentClasses, tsx)),
      ...inDecls(css.declarations, /var\(--color-[a-z0-9-]+\)/).filter(
        (h) => !colorNames.has(h.match.slice(12, -1)),
      ),
    ],
    "raw-color": [...inTsx(RAW_COLOR), ...inDecls(outside(":root"), RAW_COLOR)],
    "primitive-read": [
      ...inTsx(/--palette-/),
      ...inDecls(outside(":root", "@theme"), /var\(--palette-[a-z0-9-]+\)/),
    ],
    "spacing-primitive-read": [
      ...inTsx(/--space-(?:0|[1-9][0-9]*)\b/),
      ...inDecls(outside(":root", "@theme"), /var\(--space-(?:0|[1-9][0-9]*)\)/),
    ],
    "non-token-spacing": tsx.flatMap(({ file, text }) =>
      stringLiterals(text).flatMap((literal) =>
        [...literal.body.matchAll(/\S+/g)].flatMap((m) => {
          const utility = utilityOf(m[0]);
          const sm = SPACING_UTILITY.exec(utility);
          if (!sm || !NON_TOKEN_SPACING_VALUE.test(sm[1])) return [];
          return [{ file, line: lineAt(text, literal.index), match: m[0] }];
        }),
      ),
    ),
    "css-raw-spacing": outside(":root", "@theme").flatMap((d) => {
      if (!CSS_SPACING_DECL.test(d.text)) return [];
      const value = d.text.slice(d.text.indexOf(":") + 1);
      const m = CSS_RAW_SPACING_VALUE.exec(value);
      if (!m) return [];
      return [{ file: cssFile, line: lineAt(cssText, d.index), match: d.text }];
    }),
    "shadow-var": [
      ...inTsx(/var\(--shadow-(?!ink\b)/),
      ...inDecls(outside("@theme"), /var\(--shadow-(?!ink\b)[a-z0-9-]+\)/),
    ],
    "arbitrary-type-size": inTsx(/\btext-\[(?!clamp\()[^\]]*\]/),
    "arbitrary-value": inTsx(/\b[a-z][a-z0-9]*(?:-[a-z0-9.]+)*-\[[^\]\s"'`]+\](?![\w/-]*:)/),
    "transition-all": [
      ...inTsx(/\btransition-all\b/),
      ...inDecls(css.declarations, /^transition(?:-property)?\s*:\s*all\b/),
    ],
    "hover-unguarded": css.blocks
      .filter(
        (b) => b.prelude.includes(":hover") && !b.stack.some((s) => /\(hover:\s*hover\)/.test(s)),
      )
      .map((b) => ({ file: cssFile, line: b.line, match: b.prelude })),
    "card-clone": recipeClones(CARD_RECIPE),
    "chip-clone": recipeClones(CHIP_RECIPE),
    "section-title-clone": inTsx(
      SECTION_TITLE_SIZE,
      ({ file }) => path.join(ROOT, file) !== SECTION_PATH,
    ),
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
  };
}

const HINTS = {
  "palette-reset": "Keep `--color-*: initial` in @theme so only semantic colours become utilities.",
  "undefined-color-token": "Use a `--color-*` token declared in @theme, or add the token first.",
  "raw-color":
    "Add a `--palette-*` primitive and a semantic `--color-*` token, then use the utility.",
  "primitive-read": "Read a semantic `--color-*` token, not a `--palette-*` primitive.",
  "spacing-primitive-read": "Read a semantic `--spacing-*` token, not a raw `--space-*` primitive.",
  "non-token-spacing":
    "Use a semantic `--spacing-*` token (hair, inline, related, group, cluster, block, region, inset-*, page-*, section-*) or 0/auto instead of raw or off-grid spacing.",
  "css-raw-spacing":
    "Use a `var(--spacing-*)` token instead of a raw `px` or `rem` spacing literal in globals.css.",
  "shadow-var":
    "Use a `shadow-*` utility or `@apply shadow-*`; `var(--shadow-*)` loses the wash ink.",
  "arbitrary-type-size": "Use a stock size or a `--text-*` token (badge, meta, label, ui, lead).",
  "arbitrary-value": "Use a theme value, or name the value as a token before reaching for `[...]`.",
  "transition-all": "List the properties that change instead of `all`.",
  "hover-unguarded": "Wrap `:hover` in `@media (hover: hover)` so touch screens do not stick.",
  "card-clone": "Use the `.card` class.",
  "chip-clone": "Use the `.chip` class.",
  "section-title-clone": "Use `SectionTitle` or `SectionHeading` from components/section.tsx.",
  "docs-token-parity": "Document every @theme token in site/DESIGN.md, and only name real tokens.",
  "docs-contents-order":
    "Reorder site/DESIGN.md Contents so each entry matches its `##` heading and anchor.",
  "docs-token-table-columns":
    "Give the token table the columns `Token | Value | Purpose` in that order.",
  "docs-recipe-verbatim": "Copy the class recipe from site source into site/DESIGN.md unchanged.",
  "token-role-comment":
    "Give the @theme token a role comment on its line or the line above it in site/app/globals.css.",
  "forbidden-break":
    "Use overflow-wrap: anywhere instead of word-break: break-all or line-break: anywhere.",
  "heading-balance": "Keep text-wrap: balance on h1 through h6 in @layer base.",
  "paragraph-pretty":
    "Keep text-wrap: pretty on paragraphs, list items, and small blocks in @layer base.",
  "heading-wrap-override": "Do not override heading balance with wrap, pretty, or nowrap classes.",
  "truncate-tooltip": "Wrap truncating text in TruncatedText so it sets title only when cut.",
  "numeric-stability":
    "Keep tabular-nums and geometricPrecision on table cells and the .tabular utility.",
  "zh-rules": "Keep the :lang(zh) Chinese typography rules in site/app/globals.css.",
  "html-lang": 'Set lang="en" on the html element in site/app/__root.tsx.',
};

const hits = await collect();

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
