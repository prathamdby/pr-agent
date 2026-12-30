import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENV } from "../src/settings/envKeys.ts";
import { buildKnowledgeChunks } from "../site/lib/llmsKnowledgeBuilder.ts";
import * as ts from "tsrs/unstable/ast";
import { API } from "tsrs/unstable/sync";
import {
  HISTORICAL_MIGRATION_MAX_NUMBER,
  parseMigrationSql,
  parseMigrationFileName,
  tokenizeSql,
} from "../src/db/migrationSql.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_PG_BOSS_PARENT_INDEX_FILE = "src/agentWork/boss.ts";
const ALLOWED_PG_BOSS_PARENT_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS job_name_singleton_key_idx ON ONLY pgboss.job (name, singleton_key) WHERE singleton_key IS NOT NULL";

const SQL_EXEC_CALLEES = new Set(["query", "executeSql", "exec", "sql"]);
const DROP_INDEX_PROSE_WORDS = new Set([
  "in",
  "is",
  "must",
  "should",
  "cannot",
  "can",
  "may",
  "to",
  "on",
  "from",
  "for",
  "with",
  "statements",
  "statement",
  "clause",
  "and",
  "or",
]);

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

function normalizeSqlWhitespace(sql) {
  return sql.replace(/\s+/g, " ").trim();
}

export function checkMigrationsGuard(options = {}) {
  const migrationsDir = options.migrationsDir ?? path.join(ROOT, "migrations");
  const baselinePath =
    options.baselinePath ?? path.join(ROOT, "scripts", "baselines", "released-migrations.json");
  const guardFailures = [];

  let baseline;
  try {
    const raw = fs.readFileSync(baselinePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      guardFailures.push(`released migrations baseline must be a JSON object: ${baselinePath}`);
      return guardFailures;
    }
    baseline = parsed;
  } catch (error) {
    guardFailures.push(
      `cannot read released migrations baseline ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return guardFailures;
  }

  let entries;
  try {
    entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  } catch (error) {
    guardFailures.push(
      `cannot read migrations directory ${migrationsDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return guardFailures;
  }

  const rawSqlFiles = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      guardFailures.push(`unexpected non-file entry in migrations directory: ${entry.name}`);
      continue;
    }
    if (!entry.name.endsWith(".sql")) {
      guardFailures.push(`unexpected non-.sql file in migrations directory: ${entry.name}`);
      continue;
    }
    rawSqlFiles.push(entry.name);
  }
  const sqlFiles = rawSqlFiles.toSorted((a, b) => a.localeCompare(b));

  const fileSet = new Set(sqlFiles);
  for (const [baselineFile, expectedHash] of Object.entries(baseline)) {
    if (typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/.test(expectedHash)) {
      guardFailures.push(`invalid SHA-256 entry in released migrations baseline: ${baselineFile}`);
      continue;
    }
    if (!fileSet.has(baselineFile)) {
      guardFailures.push(`released migration missing or renamed: ${baselineFile}`);
      continue;
    }
    const actualHash = createHash("sha256")
      .update(fs.readFileSync(path.join(migrationsDir, baselineFile)))
      .digest("hex");
    if (actualHash !== expectedHash) {
      guardFailures.push(
        `released migration modified (immutable): ${baselineFile} (expected ${expectedHash}, got ${actualHash})`,
      );
    }
  }

  const parsedNames = [];
  for (const file of sqlFiles) {
    const parsedName = parseMigrationFileName(file);
    if (parsedName === null) {
      guardFailures.push(`invalid migration filename: ${file}`);
      continue;
    }
    parsedNames.push({ file, number: parsedName.number });
    if (parsedName.number <= HISTORICAL_MIGRATION_MAX_NUMBER && !Object.hasOwn(baseline, file)) {
      guardFailures.push(`unexpected historical migration outside baseline: ${file}`);
    }
  }

  const numbers = parsedNames.map((item) => item.number).toSorted((a, b) => a - b);
  const dupes = numbers.filter((n, i) => numbers.indexOf(n) !== i);
  if (dupes.length > 0) {
    guardFailures.push(`duplicate migration numbers: ${[...new Set(dupes)].join(", ")}`);
  }
  for (let i = 0; i < numbers.length; i += 1) {
    if (numbers[i] !== i + 1) {
      guardFailures.push(
        `migration numbering gap: expected ${String(i + 1).padStart(3, "0")}, have ${numbers.length} files ending at ${String(numbers[numbers.length - 1]).padStart(3, "0")}`,
      );
      break;
    }
  }

  for (const item of parsedNames) {
    if (item.number <= HISTORICAL_MIGRATION_MAX_NUMBER) continue;
    const rawSql = fs.readFileSync(path.join(migrationsDir, item.file), "utf8");
    const result = parseMigrationSql(item.file, rawSql);
    if (!result.ok) {
      for (const diag of result.diagnostics) {
        guardFailures.push(
          `migration policy violation in ${diag.file}:${diag.line} [${diag.kind}]: ${diag.reason} (${diag.suggestion})`,
        );
      }
    }
  }

  return guardFailures;
}

const REINDEX_TRUE_VALUES = new Set(["true", "on", "t", "y", "yes", "1"]);

function unwrapParens(node) {
  let current = node;
  while (current !== undefined && ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function hasStringConcatParent(node) {
  let parent = node.parent;
  while (parent !== undefined && ts.isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  return (
    parent !== undefined &&
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    isStringLikeExpression(parent)
  );
}

function isStringLikeExpression(node) {
  const expr = unwrapParens(node);
  if (expr === undefined) return false;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return true;
  if (ts.isTemplateExpression(expr)) return true;
  if (
    ts.isBinaryExpression(expr) &&
    expr.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    (isStringLikeExpression(expr.left) || isStringLikeExpression(expr.right))
  ) {
    return true;
  }
  return false;
}

function extractStringRepresentation(node) {
  const expr = unwrapParens(node);
  if (expr === undefined) {
    return { text: " __ts_expr__ ", hasDynamic: true };
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { text: expr.text, hasDynamic: false };
  }
  if (ts.isTemplateExpression(expr)) {
    let text = expr.head.text;
    for (const span of expr.templateSpans) {
      text += " __ts_expr__ " + span.literal.text;
    }
    return { text, hasDynamic: true };
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = isStringLikeExpression(expr.left)
      ? extractStringRepresentation(expr.left)
      : { text: " __ts_expr__ ", hasDynamic: true };
    const right = isStringLikeExpression(expr.right)
      ? extractStringRepresentation(expr.right)
      : { text: " __ts_expr__ ", hasDynamic: true };
    return {
      text: left.text + right.text,
      hasDynamic: left.hasDynamic || right.hasDynamic,
    };
  }
  return { text: " __ts_expr__ ", hasDynamic: true };
}

function visitEmbeddedExpressions(node, visit) {
  const expr = unwrapParens(node);
  if (expr === undefined) return;
  if (ts.isTemplateExpression(expr)) {
    for (const span of expr.templateSpans) {
      visit(span.expression);
    }
    return;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    if (isStringLikeExpression(expr.left)) {
      visitEmbeddedExpressions(expr.left, visit);
    } else {
      visit(expr.left);
    }
    if (isStringLikeExpression(expr.right)) {
      visitEmbeddedExpressions(expr.right, visit);
    } else {
      visit(expr.right);
    }
  }
}

function isTruthyReindexOptionValue(tok) {
  if (tok === undefined) return false;
  if (tok.kind === "word") return REINDEX_TRUE_VALUES.has(tok.lower);
  if (tok.kind === "string") return REINDEX_TRUE_VALUES.has(tok.value.trim().toLowerCase());
  if (tok.kind === "number") return tok.raw === "1";
  return false;
}

function parseReindexConcurrentlyOption(tokens, openParenIndex) {
  let sawConcurrently = false;
  let j = openParenIndex + 1;
  while (j < tokens.length && !isSymbolToken(tokens[j], ")")) {
    const optionName = tokenUpper(tokens[j]);
    if (optionName === "CONCURRENTLY") {
      const nextTok = tokens[j + 1];
      if (nextTok === undefined || isSymbolToken(nextTok, ",") || isSymbolToken(nextTok, ")")) {
        sawConcurrently = true;
        j += 1;
      } else {
        sawConcurrently = isTruthyReindexOptionValue(nextTok);
        j += 2;
      }
      if (isSymbolToken(tokens[j], ",")) j += 1;
      continue;
    }
    j += 1;
  }
  return { sawConcurrently, nextIndex: j + 1 };
}

function findBlockingIndexDdlInRawText(text, inSqlCall) {
  const createMatch =
    /\bcreate\s+(?:unique\s+)?index\b(?!\s+concurrently\b)[^;]*(?:\bon\s+(?:only\s+)?["a-z_]|if\s+not\s+exists\b)/i;
  if (createMatch.test(text)) {
    return "blocking CREATE INDEX without CONCURRENTLY";
  }
  const dropMatch = inSqlCall
    ? /\bdrop\s+index\b(?!\s+concurrently\b)\s+(?:if\s+exists\b|["a-z_])/i
    : /(?:^|[;]\s*|\bexecute\s+['"]?\s*)drop\s+index\b(?!\s+concurrently\b)\s+(?:if\s+exists\b|["a-z_])/i;
  if (dropMatch.test(text)) {
    return "blocking DROP INDEX without CONCURRENTLY";
  }
  const reindexMatch = /\breindex\b[^;]*\b(?:index|table|schema|database|system)\b/i;
  if (reindexMatch.test(text)) {
    const hasConcurrentReindex =
      /\breindex\s+(?:index|table|schema|database|system)\s+concurrently\b/i.test(text) ||
      /\breindex\s*\([^)]*\bconcurrently\b(?:\s*(?:true|on|1|'true'|'on'|'1'))?\s*[,)]/i.test(text);
    if (!hasConcurrentReindex) {
      return "blocking REINDEX without CONCURRENTLY";
    }
  }
  return null;
}

function isInsideSqlExecCall(node) {
  let current = node.parent;
  while (current) {
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      if (ts.isIdentifier(callee) && SQL_EXEC_CALLEES.has(callee.text)) return true;
      if (ts.isPropertyAccessExpression(callee) && SQL_EXEC_CALLEES.has(callee.name.text)) {
        return true;
      }
      return false;
    }
    if (
      ts.isBlock(current) ||
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isSourceFile(current) ||
      ts.isVariableDeclaration(current)
    ) {
      return false;
    }
    current = current.parent;
  }
  return false;
}

function tokenUpper(tok) {
  if (tok === undefined || tok.kind !== "word") return "";
  return tok.lower.toUpperCase();
}

function isIdentToken(tok) {
  return tok !== undefined && (tok.kind === "word" || tok.kind === "quoted_ident");
}

function isSymbolToken(tok, symbol) {
  return tok !== undefined && tok.kind === "symbol" && tok.raw === symbol;
}

function findBlockingIndexDdlViolation(text, hasDynamic, inSqlCall, relPath, depth = 0) {
  const tokenized = tokenizeSql(text);
  if (!tokenized.ok) {
    return findBlockingIndexDdlInRawText(text, inSqlCall);
  }
  const tokens = tokenized.tokens.filter(
    (tok) => tok.kind !== "line_comment" && tok.kind !== "block_comment",
  );
  if (tokens.length === 0) return null;

  const isAllowedBossParent =
    !hasDynamic &&
    relPath === ALLOWED_PG_BOSS_PARENT_INDEX_FILE &&
    normalizeSqlWhitespace(text) === ALLOWED_PG_BOSS_PARENT_INDEX_SQL;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      depth < 3 &&
      tok !== undefined &&
      (tok.kind === "dollar_string" ||
        (tok.kind === "string" && tokenUpper(tokens[i - 1]) === "EXECUTE"))
    ) {
      const nested = findBlockingIndexDdlViolation(tok.value, hasDynamic, true, relPath, depth + 1);
      if (nested !== null) return nested;
      continue;
    }

    const word = tokenUpper(tok);
    const atStmtStart =
      i === 0 || isSymbolToken(tokens[i - 1], ";") || tokenUpper(tokens[i - 1]) === "EXECUTE";

    if (word === "CREATE") {
      let nextIdx = i + 1;
      if (tokenUpper(tokens[nextIdx]) === "UNIQUE") nextIdx += 1;
      if (tokenUpper(tokens[nextIdx]) !== "INDEX") continue;
      const afterIndex = nextIdx + 1;
      if (tokenUpper(tokens[afterIndex]) === "CONCURRENTLY") continue;

      let hasOnClause = false;
      let hasIfNotExists = false;
      let hasProseEllipsis = false;
      for (let j = afterIndex; j < tokens.length; j += 1) {
        if (isSymbolToken(tokens[j], ";")) break;
        if (
          isSymbolToken(tokens[j], ".") &&
          isSymbolToken(tokens[j + 1], ".") &&
          isSymbolToken(tokens[j + 2], ".")
        ) {
          hasProseEllipsis = true;
          break;
        }
        if (
          tokenUpper(tokens[j]) === "IF" &&
          tokenUpper(tokens[j + 1]) === "NOT" &&
          tokenUpper(tokens[j + 2]) === "EXISTS"
        ) {
          hasIfNotExists = true;
        }
        if (tokenUpper(tokens[j]) === "ON") {
          const target = tokens[j + 1];
          if (isIdentToken(target)) {
            const afterTarget = tokenUpper(target) === "ONLY" ? tokens[j + 2] : target;
            if (isIdentToken(afterTarget)) {
              hasOnClause = true;
              break;
            }
          }
        }
      }

      if (
        !hasProseEllipsis &&
        ((atStmtStart && (hasOnClause || hasIfNotExists)) || (inSqlCall && hasOnClause))
      ) {
        if (isAllowedBossParent) return null;
        return "blocking CREATE INDEX without CONCURRENTLY";
      }
    }

    if (word === "DROP" && tokenUpper(tokens[i + 1]) === "INDEX") {
      const afterIndex = i + 2;
      if (tokenUpper(tokens[afterIndex]) === "CONCURRENTLY") continue;
      const next = tokens[afterIndex];
      if (next === undefined) continue;

      const isIfExists =
        tokenUpper(next) === "IF" && tokenUpper(tokens[afterIndex + 1]) === "EXISTS";
      const isIdentifierTarget =
        isIdentToken(next) &&
        !(next.kind === "word" && DROP_INDEX_PROSE_WORDS.has(next.lower)) &&
        (tokens[afterIndex + 1] === undefined ||
          isSymbolToken(tokens[afterIndex + 1], ";") ||
          isSymbolToken(tokens[afterIndex + 1], ".") ||
          isSymbolToken(tokens[afterIndex + 1], ",") ||
          tokenUpper(tokens[afterIndex + 1]) === "CASCADE" ||
          tokenUpper(tokens[afterIndex + 1]) === "RESTRICT");

      if ((atStmtStart && (isIfExists || isIdentifierTarget)) || inSqlCall) {
        return "blocking DROP INDEX without CONCURRENTLY";
      }
    }

    if (word === "REINDEX") {
      let j = i + 1;
      let sawConcurrently = false;
      if (isSymbolToken(tokens[j], "(")) {
        const parsedOption = parseReindexConcurrentlyOption(tokens, j);
        sawConcurrently = parsedOption.sawConcurrently;
        j = parsedOption.nextIndex;
      }
      if (tokenUpper(tokens[j]) === "VERBOSE") j += 1;
      const targetKind = tokenUpper(tokens[j]);
      if (
        targetKind === "INDEX" ||
        targetKind === "TABLE" ||
        targetKind === "SCHEMA" ||
        targetKind === "DATABASE" ||
        targetKind === "SYSTEM"
      ) {
        if (tokenUpper(tokens[j + 1]) === "CONCURRENTLY") sawConcurrently = true;
        if (!sawConcurrently && (atStmtStart || inSqlCall)) {
          return "blocking REINDEX without CONCURRENTLY";
        }
      }
    }
  }

  return null;
}

export function checkSourceIndexDdlGuard(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const srcDir = options.srcDir ?? path.join(rootDir, "src");
  const tsconfigPath = options.tsconfigPath ?? path.join(rootDir, "tsconfig.json");
  const guardFailures = [];

  const api = new API();
  let snapshot;
  try {
    snapshot = api.createSnapshot({ openProjects: [tsconfigPath] });
    const project = snapshot.getProject(tsconfigPath);
    if (!project) {
      guardFailures.push(`missing TypeScript project for source index DDL guard: ${tsconfigPath}`);
      return guardFailures;
    }

    const walk = (directory) => {
      if (!fs.existsSync(directory)) return;
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".output") {
          continue;
        }
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
        const source = project.program.getSourceFile(fullPath);
        if (!source) {
          guardFailures.push(`unparsed TypeScript source file in index DDL guard: ${fullPath}`);
          continue;
        }
        const relPath = path.relative(rootDir, fullPath).split(path.sep).join("/");

        const visit = (node) => {
          if (!ts.isParenthesizedExpression(node) && isStringLikeExpression(node)) {
            if (!hasStringConcatParent(node)) {
              const extracted = extractStringRepresentation(node);
              const violation = findBlockingIndexDdlViolation(
                extracted.text,
                extracted.hasDynamic,
                isInsideSqlExecCall(node),
                relPath,
              );
              if (violation !== null) {
                const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
                guardFailures.push(
                  `source index DDL violation in ${relPath}:${pos.line + 1}: ${violation}`,
                );
              }
              visitEmbeddedExpressions(node, visit);
            }
            return;
          }
          node.forEachChild(visit);
        };

        visit(source);
      }
    };

    walk(srcDir);
  } finally {
    snapshot?.dispose();
    api.close();
  }

  return guardFailures;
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

function runAllDomainGuards() {
  const failures = [];
  const fail = (msg) => failures.push(msg);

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
    if (fs.existsSync(path.join(ROOT, "site", "package.json"))) {
      manifestPaths.push("site/package.json");
    }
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
      const manifest =
        manifestPath === "package.json" ? rootManifest : readJsonObject(manifestPath);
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
        label: "retired writablePrCheckout or TRIAGE_QUEUE reference",
        pattern:
          /\b(?:writablePrCheckout|withWritablePrCheckout|TRIAGE_QUEUE|TRIAGE_DEAD_LETTER_QUEUE)\b/,
        allow: new Set(),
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
      {
        label: "raw git subprocess spawn/execFile",
        pattern: /\b(?:execFile|spawn)(?:Sync)?\s*\(\s*["']git["']/,
        allow: new Set(["src/prWorkspace/gitProcess.ts", "src/prWorkspace/gitGateway.ts"]),
      },
      {
        label: "raw evlog import outside src/evlog.ts",
        pattern: /\bfrom\s+["']evlog["']/,
        allow: new Set(["src/evlog.ts", "src/analytics/logShipper.ts"]),
      },
      {
        label: "initEvlog with redact: false",
        pattern: /\binitEvlog\s*\([\s\S]{0,400}\bredact\s*:\s*false\b/,
        allow: new Set(),
      },
      {
        label: "unscoped mintInstallationToken/mintScopedInstallationAuth call outside src/github/",
        pattern: /\b(?:mintInstallationToken|mintScopedInstallationAuth)\s*\(/,
        allow: new Set(["src/agentWork/installationSurface.ts"]),
        allowPrefix: "src/github/",
      },
    ];

    for (const rel of srcFiles) {
      const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
      for (const rule of singleOwnerRules) {
        const allowedByPrefix = rule.allowPrefix ? rel.startsWith(rule.allowPrefix) : false;
        if (!rule.allow.has(rel) && !allowedByPrefix && rule.pattern.test(content)) {
          fail(
            `single-owner seam violation (${rule.label}) in ${rel}; allowed only in ${[...rule.allow, ...(rule.allowPrefix ? [`${rule.allowPrefix}*`] : [])].join(", ")}`,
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

  failures.push(...checkMigrationsGuard());
  failures.push(...checkSourceIndexDdlGuard());

  const registryPath = path.join(ROOT, "site", "lib", "generatedRegistry.json");
  const llmsPath = path.join(ROOT, "site", "public", "llms.txt");
  failures.push(
    ...checkSiteDrift({
      registryText: fs.existsSync(registryPath) ? fs.readFileSync(registryPath, "utf8") : null,
      llmsText: fs.existsSync(llmsPath) ? fs.readFileSync(llmsPath, "utf8") : null,
    }),
  );

  checkBannedPackages();
  checkDisabledOxlintRules();
  checkSingleOwnerSeams();
  checkDocLinksAndNpmScripts();

  if (failures.length > 0) {
    console.error(`Domain guard failures:\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("Domain guards passed.");
}

export function checkSiteDrift({
  registryText,
  llmsText,
  expectedFeatureKeys = Object.values(ENV).filter((key) => key.startsWith("FEATURE_")),
}) {
  const driftFailures = [];
  const expectedFeatureSet = new Set(expectedFeatureKeys);
  let parsedRegistry = null;

  if (registryText === null) {
    driftFailures.push(
      "site drift: site/lib/generatedRegistry.json is missing; run npm run gen:surfaces",
    );
  } else {
    let validJson = true;
    try {
      const parsed = JSON.parse(registryText);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        validJson = false;
      } else {
        parsedRegistry = parsed;
      }
    } catch {
      validJson = false;
    }

    if (!validJson) {
      driftFailures.push(
        "site drift: site/lib/generatedRegistry.json is malformed JSON; run npm run gen:surfaces",
      );
    } else {
      const registryKeys = Array.isArray(parsedRegistry.features)
        ? parsedRegistry.features
            .map((entry) => (typeof entry?.key === "string" ? entry.key : ""))
            .filter(Boolean)
        : [];
      const registrySet = new Set(registryKeys);
      let keysValid = true;
      if (registrySet.size !== registryKeys.length) {
        keysValid = false;
        driftFailures.push(
          "site drift: site/lib/generatedRegistry.json contains duplicate feature keys",
        );
      }
      for (const key of expectedFeatureKeys) {
        if (!registrySet.has(key)) {
          keysValid = false;
          driftFailures.push(`site drift: ${key} missing from site/lib/generatedRegistry.json`);
        }
      }
      for (const key of registryKeys) {
        if (!expectedFeatureSet.has(key)) {
          keysValid = false;
          driftFailures.push(
            `site drift: unknown feature ${key} in site/lib/generatedRegistry.json`,
          );
        }
      }

      if (keysValid) {
        try {
          const chunks = buildKnowledgeChunks(parsedRegistry);
          const featuresChunk = chunks.find((chunk) => chunk.id === "features");
          if (!featuresChunk) {
            driftFailures.push(
              "site drift: features chunk missing from site/lib/llmsKnowledgeBuilder.ts",
            );
          } else {
            for (const key of expectedFeatureKeys) {
              if (!new RegExp(`^${key}:`, "m").test(featuresChunk.body)) {
                driftFailures.push(
                  `site drift: ${key} missing from rendered features chunk in site/lib/llmsKnowledgeBuilder.ts`,
                );
              }
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          driftFailures.push(
            `site drift: failed to build knowledge chunks from site/lib/generatedRegistry.json (${message})`,
          );
        }
      }
    }
  }

  if (llmsText === null) {
    driftFailures.push("site drift: site/public/llms.txt is missing; run npm run gen:surfaces");
  } else {
    for (const key of expectedFeatureKeys) {
      if (!new RegExp(`^${key}:`, "m").test(llmsText)) {
        driftFailures.push(`site drift: ${key} missing from site/public/llms.txt`);
      }
    }
  }

  return driftFailures;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  runAllDomainGuards();
}
