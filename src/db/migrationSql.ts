const NO_TRANSACTION_DIRECTIVE = "-- migration: no-transaction";
const MIGRATION_FILENAME_RE = /^(\d{3,})_([a-z][a-z0-9_]*)\.sql$/;
const MAX_POSTGRES_IDENTIFIER_BYTES = 63;

export const HISTORICAL_MIGRATION_MAX_NUMBER = 51;
export const STRICT_DDL_MIGRATION_MIN_NUMBER = 56;

export type MigrationErrorKind = "invalid_migration_directive" | "migration_statement_disallowed";

export type MigrationDiagnostic = {
  readonly file: string;
  readonly line: number;
  readonly kind: MigrationErrorKind;
  readonly reason: string;
  readonly suggestion: string;
};

export type IndexKeyColumn = {
  readonly column: string;
  readonly direction: "asc" | "desc";
  readonly nulls: "first" | "last";
};

export type IndexNullTestPredicate = {
  readonly kind: "null_test";
  readonly column: string;
  readonly operator: "is_null" | "is_not_null";
};

export type IndexPredicate =
  | IndexNullTestPredicate
  | {
      readonly kind: "and";
      readonly clauses: readonly IndexNullTestPredicate[];
    };

export type CreateConcurrentIndexDescriptor = {
  readonly kind: "create_index";
  readonly unique: boolean;
  readonly indexName: string;
  readonly tableSchema: string | null;
  readonly tableName: string;
  readonly method: "btree";
  readonly columns: readonly IndexKeyColumn[];
  readonly predicate: IndexPredicate | null;
  readonly sql: string;
  readonly line: number;
};

export type DropConcurrentIndexDescriptor = {
  readonly kind: "drop_index";
  readonly indexSchema: string | null;
  readonly indexName: string;
  readonly sql: string;
  readonly line: number;
};

export type ConcurrentMigrationStatement =
  | CreateConcurrentIndexDescriptor
  | DropConcurrentIndexDescriptor;

export type ParsedMigration =
  | {
      readonly mode: "transactional";
      readonly file: string;
      readonly sql: string;
      readonly statementCount: number;
    }
  | {
      readonly mode: "no-transaction";
      readonly file: string;
      readonly statements: readonly ConcurrentMigrationStatement[];
    };

export type MigrationParseResult =
  | { readonly ok: true; readonly migration: ParsedMigration }
  | { readonly ok: false; readonly diagnostics: readonly MigrationDiagnostic[] };

export type SqlToken =
  | {
      readonly kind: "word";
      readonly raw: string;
      readonly lower: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "quoted_ident";
      readonly raw: string;
      readonly value: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "string";
      readonly raw: string;
      readonly value: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "dollar_string";
      readonly raw: string;
      readonly tag: string;
      readonly value: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "number";
      readonly raw: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "symbol";
      readonly raw: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "line_comment";
      readonly raw: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "block_comment";
      readonly raw: string;
      readonly line: number;
      readonly start: number;
      readonly end: number;
    };

export type LexResult =
  | { readonly ok: true; readonly tokens: readonly SqlToken[] }
  | { readonly ok: false; readonly line: number; readonly reason: string };

type ParsedStatement = {
  readonly tokens: readonly SqlToken[];
  readonly sql: string;
  readonly line: number;
};

type ParsedIdentifier = {
  readonly name: string;
  readonly quoted: boolean;
};

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function isValidPostgresIdentifier(value: string): boolean {
  if (value.length === 0) return false;
  if (value.includes("\0")) return false;
  return utf8ByteLength(value) <= MAX_POSTGRES_IDENTIFIER_BYTES;
}

export function parseMigrationFileName(
  fileName: string,
): { readonly number: number; readonly slug: string } | null {
  const match = MIGRATION_FILENAME_RE.exec(fileName);
  if (!match) return null;
  const numStr = match[1];
  const slug = match[2];
  if (numStr === undefined || slug === undefined) return null;
  const num = Number(numStr);
  if (!Number.isSafeInteger(num) || num < 1) return null;
  return { number: num, slug };
}

export function isHistoricalMigrationFile(fileName: string): boolean {
  const parsed = parseMigrationFileName(fileName);
  return parsed !== null && parsed.number <= HISTORICAL_MIGRATION_MAX_NUMBER;
}

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
}

function isWordContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isWordStart(ch) || (code >= 48 && code <= 57) || code === 36;
}

function isDollarTagStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
}

function isDollarTagContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isDollarTagStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function matchDollarTag(source: string, index: number): string | null {
  if (source[index] !== "$") return null;
  if (source[index + 1] === "$") return "$$";
  const first = source[index + 1];
  if (first === undefined || !isDollarTagStart(first)) return null;
  let pos = index + 2;
  while (pos < source.length) {
    const ch = source[pos];
    if (ch === "$") return source.slice(index, pos + 1);
    if (ch === undefined || !isDollarTagContinue(ch)) return null;
    pos += 1;
  }
  return null;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") count += 1;
  }
  return count;
}

export function normalizeLineEndings(source: string): string {
  return source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

export function tokenizeSql(rawSource: string): LexResult {
  const source = normalizeLineEndings(rawSource);
  const tokens: SqlToken[] = [];
  let i = 0;
  let line = 1;

  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) break;

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }

    if (ch === "-" && source[i + 1] === "-") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      tokens.push({
        kind: "line_comment",
        raw: source.slice(start, i),
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if (ch === "/" && source[i + 1] === "*") {
      const start = i;
      const startLine = line;
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") line += 1;
          i += 1;
        }
      }
      if (depth > 0) {
        return { ok: false, line: startLine, reason: "Unterminated block comment" };
      }
      tokens.push({
        kind: "block_comment",
        raw: source.slice(start, i),
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if ((ch === "e" || ch === "E") && source[i + 1] === "'") {
      const start = i;
      const startLine = line;
      i += 2;
      let value = "";
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === "\\") {
          const escaped = source[i + 1];
          if (escaped === undefined) break;
          if (escaped === "\n") line += 1;
          value += escaped;
          i += 2;
          continue;
        }
        if (current === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (current === "\n") line += 1;
        value += current ?? "";
        i += 1;
      }
      if (!closed) {
        return { ok: false, line: startLine, reason: "Unterminated escape string literal" };
      }
      tokens.push({
        kind: "string",
        raw: source.slice(start, i),
        value,
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if (
      (ch === "b" || ch === "B" || ch === "x" || ch === "X" || ch === "n" || ch === "N") &&
      source[i + 1] === "'"
    ) {
      const start = i;
      const startLine = line;
      i += 2;
      let value = "";
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (current === "\n") line += 1;
        value += current ?? "";
        i += 1;
      }
      if (!closed) {
        return { ok: false, line: startLine, reason: "Unterminated string literal" };
      }
      tokens.push({
        kind: "string",
        raw: source.slice(start, i),
        value,
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if ((ch === "u" || ch === "U") && source[i + 1] === "&" && source[i + 2] === "'") {
      const start = i;
      const startLine = line;
      i += 3;
      let value = "";
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (current === "\n") line += 1;
        value += current ?? "";
        i += 1;
      }
      if (!closed) {
        return { ok: false, line: startLine, reason: "Unterminated Unicode string literal" };
      }
      tokens.push({
        kind: "string",
        raw: source.slice(start, i),
        value,
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if (ch === "'") {
      const start = i;
      const startLine = line;
      i += 1;
      let value = "";
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (current === "\n") line += 1;
        value += current ?? "";
        i += 1;
      }
      if (!closed) {
        return { ok: false, line: startLine, reason: "Unterminated single-quoted string literal" };
      }
      tokens.push({
        kind: "string",
        raw: source.slice(start, i),
        value,
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if (ch === '"') {
      const start = i;
      const startLine = line;
      i += 1;
      let value = "";
      let closed = false;
      while (i < source.length) {
        const current = source[i];
        if (current === '"') {
          if (source[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        if (current === "\n") line += 1;
        value += current ?? "";
        i += 1;
      }
      if (!closed) {
        return { ok: false, line: startLine, reason: "Unterminated double-quoted identifier" };
      }
      if (value.length === 0) {
        return { ok: false, line: startLine, reason: "Zero-length delimited identifier" };
      }
      tokens.push({
        kind: "quoted_ident",
        raw: source.slice(start, i),
        value,
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if (ch === "$") {
      const tag = matchDollarTag(source, i);
      if (tag !== null) {
        const start = i;
        const startLine = line;
        const bodyStart = i + tag.length;
        const closeAt = source.indexOf(tag, bodyStart);
        if (closeAt === -1) {
          return {
            ok: false,
            line: startLine,
            reason: `Unterminated dollar-quoted string (${tag})`,
          };
        }
        const value = source.slice(bodyStart, closeAt);
        line += countNewlines(value);
        i = closeAt + tag.length;
        tokens.push({
          kind: "dollar_string",
          raw: source.slice(start, i),
          tag,
          value,
          line: startLine,
          start,
          end: i,
        });
        continue;
      }
    }

    if (isWordStart(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < source.length) {
        const next = source[i];
        if (next === undefined || !isWordContinue(next)) break;
        i += 1;
      }
      const raw = source.slice(start, i);
      tokens.push({
        kind: "word",
        raw,
        lower: raw.toLowerCase(),
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < source.length) {
        const next = source[i];
        if (next === undefined || (!isDigit(next) && next !== "." && next !== "_")) break;
        i += 1;
      }
      tokens.push({
        kind: "number",
        raw: source.slice(start, i),
        line: startLine,
        start,
        end: i,
      });
      continue;
    }

    tokens.push({
      kind: "symbol",
      raw: ch,
      line,
      start: i,
      end: i + 1,
    });
    i += 1;
  }

  return { ok: true, tokens };
}

function splitStatements(normalizedSource: string, tokens: readonly SqlToken[]): ParsedStatement[] {
  const statements: ParsedStatement[] = [];
  let current: SqlToken[] = [];

  for (const token of tokens) {
    if (token.kind === "line_comment" || token.kind === "block_comment") continue;
    if (token.kind === "symbol" && token.raw === ";") {
      if (current.length > 0) {
        const first = current[0];
        const last = current[current.length - 1];
        if (first !== undefined && last !== undefined) {
          statements.push({
            tokens: current,
            sql: normalizedSource.slice(first.start, last.end),
            line: first.line,
          });
        }
        current = [];
      }
      continue;
    }
    current.push(token);
  }

  if (current.length > 0) {
    const first = current[0];
    const last = current[current.length - 1];
    if (first !== undefined && last !== undefined) {
      statements.push({
        tokens: current,
        sql: normalizedSource.slice(first.start, last.end),
        line: first.line,
      });
    }
  }

  return statements;
}

function isKeyword(token: SqlToken | undefined, keyword: string): boolean {
  return token !== undefined && token.kind === "word" && token.lower === keyword;
}

function isSymbol(token: SqlToken | undefined, sym: string): boolean {
  return token !== undefined && token.kind === "symbol" && token.raw === sym;
}

function parseIdent(token: SqlToken | undefined): ParsedIdentifier | null {
  if (token === undefined) return null;
  if (token.kind === "word") {
    return { name: token.lower, quoted: false };
  }
  if (token.kind === "quoted_ident") {
    return { name: token.value, quoted: true };
  }
  return null;
}

function parseQualifiedName(
  tokens: readonly SqlToken[],
  startIndex: number,
):
  | {
      readonly ok: true;
      readonly schema: string | null;
      readonly name: string;
      readonly nextIndex: number;
    }
  | { readonly ok: false; readonly reason: string; readonly line: number } {
  const firstToken = tokens[startIndex];
  const first = parseIdent(firstToken);
  if (first === null || firstToken === undefined) {
    return {
      ok: false,
      reason: "Expected an identifier",
      line: firstToken?.line ?? tokens[startIndex - 1]?.line ?? 1,
    };
  }
  if (!isValidPostgresIdentifier(first.name)) {
    return {
      ok: false,
      reason: `Identifier "${first.name}" is invalid or exceeds PostgreSQL's 63-byte limit`,
      line: firstToken.line,
    };
  }
  if (!isSymbol(tokens[startIndex + 1], ".")) {
    return {
      ok: true,
      schema: null,
      name: first.name,
      nextIndex: startIndex + 1,
    };
  }
  const secondToken = tokens[startIndex + 2];
  const second = parseIdent(secondToken);
  if (second === null || secondToken === undefined) {
    return {
      ok: false,
      reason: "Expected an identifier after schema qualifier '.'",
      line: secondToken?.line ?? firstToken.line,
    };
  }
  if (!isValidPostgresIdentifier(second.name)) {
    return {
      ok: false,
      reason: `Identifier "${second.name}" is invalid or exceeds PostgreSQL's 63-byte limit`,
      line: secondToken.line,
    };
  }
  if (isSymbol(tokens[startIndex + 3], ".")) {
    return {
      ok: false,
      reason: "Cross-database three-part object names are not supported",
      line: tokens[startIndex + 3]?.line ?? secondToken.line,
    };
  }
  return {
    ok: true,
    schema: first.name,
    name: second.name,
    nextIndex: startIndex + 3,
  };
}

function isTransactionControlStatement(tokens: readonly SqlToken[]): boolean {
  const first = tokens[0];
  const second = tokens[1];
  if (first === undefined || first.kind !== "word") return false;
  switch (first.lower) {
    case "begin":
    case "commit":
    case "end":
    case "rollback":
    case "abort":
    case "savepoint":
      return true;
    case "start":
      return isKeyword(second, "transaction");
    case "prepare":
      return isKeyword(second, "transaction");
    case "release":
      return (
        isKeyword(second, "savepoint") || second?.kind === "word" || second?.kind === "quoted_ident"
      );
    default:
      return false;
  }
}

function isSessionManagementStatement(tokens: readonly SqlToken[]): boolean {
  const first = tokens[0];
  if (first === undefined || first.kind !== "word") return false;
  switch (first.lower) {
    case "set":
    case "reset":
    case "discard":
    case "listen":
    case "unlisten":
    case "notify":
    case "deallocate":
    case "close":
      return true;
    default:
      return false;
  }
}

function parseNullTestClause(
  tokens: readonly SqlToken[],
  startIndex: number,
  endIndex: number,
):
  | {
      readonly ok: true;
      readonly clauses: readonly IndexNullTestPredicate[];
      readonly nextIndex: number;
    }
  | { readonly ok: false; readonly reason: string; readonly line: number } {
  const firstToken = tokens[startIndex];
  if (startIndex >= endIndex || firstToken === undefined) {
    return {
      ok: false,
      reason: "Expected a null-test predicate after WHERE",
      line: tokens[startIndex - 1]?.line ?? 1,
    };
  }

  if (isSymbol(firstToken, "(")) {
    let depth = 1;
    let closeAt = startIndex + 1;
    while (closeAt < endIndex && depth > 0) {
      if (isSymbol(tokens[closeAt], "(")) depth += 1;
      else if (isSymbol(tokens[closeAt], ")")) depth -= 1;
      if (depth > 0) closeAt += 1;
    }
    if (depth !== 0) {
      return {
        ok: false,
        reason: "Unbalanced parentheses in WHERE predicate",
        line: firstToken.line,
      };
    }
    const inner = parseNullTestPredicateRange(tokens, startIndex + 1, closeAt);
    if (!inner.ok) return inner;
    return { ok: true, clauses: inner.clauses, nextIndex: closeAt + 1 };
  }

  const colIdent = parseIdent(firstToken);
  if (colIdent === null) {
    return {
      ok: false,
      reason:
        "WHERE predicate supports only simple '<column> IS NULL' or '<column> IS NOT NULL' clauses",
      line: firstToken.line,
    };
  }
  if (
    !colIdent.quoted &&
    (colIdent.name === "not" || colIdent.name === "and" || colIdent.name === "or")
  ) {
    return {
      ok: false,
      reason:
        "WHERE predicate supports only '<column> IS NULL' and '<column> IS NOT NULL' joined by AND",
      line: firstToken.line,
    };
  }
  if (!isValidPostgresIdentifier(colIdent.name)) {
    return {
      ok: false,
      reason: `Predicate column identifier "${colIdent.name}" is invalid`,
      line: firstToken.line,
    };
  }

  const afterCol = tokens[startIndex + 1];
  if (!isKeyword(afterCol, "is")) {
    return {
      ok: false,
      reason: "WHERE predicate supports only '<column> IS NULL' or '<column> IS NOT NULL'",
      line: afterCol?.line ?? firstToken.line,
    };
  }

  if (isKeyword(tokens[startIndex + 2], "null")) {
    return {
      ok: true,
      clauses: [{ kind: "null_test", column: colIdent.name, operator: "is_null" }],
      nextIndex: startIndex + 3,
    };
  }

  if (isKeyword(tokens[startIndex + 2], "not") && isKeyword(tokens[startIndex + 3], "null")) {
    return {
      ok: true,
      clauses: [{ kind: "null_test", column: colIdent.name, operator: "is_not_null" }],
      nextIndex: startIndex + 4,
    };
  }

  return {
    ok: false,
    reason: "WHERE predicate supports only '<column> IS NULL' or '<column> IS NOT NULL'",
    line: tokens[startIndex + 2]?.line ?? firstToken.line,
  };
}

function parseNullTestPredicateRange(
  tokens: readonly SqlToken[],
  startIndex: number,
  endIndex: number,
):
  | { readonly ok: true; readonly clauses: readonly IndexNullTestPredicate[] }
  | { readonly ok: false; readonly reason: string; readonly line: number } {
  const allClauses: IndexNullTestPredicate[] = [];
  let idx = startIndex;

  while (idx < endIndex) {
    const part = parseNullTestClause(tokens, idx, endIndex);
    if (!part.ok) return part;
    allClauses.push(...part.clauses);
    idx = part.nextIndex;
    if (idx >= endIndex) break;
    const conj = tokens[idx];
    if (!isKeyword(conj, "and")) {
      return {
        ok: false,
        reason: "WHERE predicate supports only AND-joined null-test clauses",
        line: conj?.line ?? tokens[idx - 1]?.line ?? 1,
      };
    }
    idx += 1;
    if (idx >= endIndex) {
      return {
        ok: false,
        reason: "Trailing AND in WHERE predicate",
        line: conj?.line ?? 1,
      };
    }
  }

  if (allClauses.length === 0) {
    return {
      ok: false,
      reason: "Empty WHERE predicate",
      line: tokens[startIndex]?.line ?? 1,
    };
  }

  return { ok: true, clauses: allClauses };
}

function buildIndexPredicate(clauses: readonly IndexNullTestPredicate[]): IndexPredicate {
  if (clauses.length === 1 && clauses[0] !== undefined) {
    return clauses[0];
  }
  return { kind: "and", clauses };
}

export function flattenIndexPredicate(
  predicate: IndexPredicate | null,
): readonly IndexNullTestPredicate[] {
  if (predicate === null) return [];
  if (predicate.kind === "null_test") return [predicate];
  return predicate.clauses;
}

export function parseDeparsedNullPredicate(expr: string | null): IndexPredicate | null {
  if (expr === null || expr.trim().length === 0) return null;
  const lexed = tokenizeSql(expr);
  if (!lexed.ok) return null;
  const codeTokens = lexed.tokens.filter(
    (t) => t.kind !== "line_comment" && t.kind !== "block_comment",
  );
  if (codeTokens.length === 0) return null;
  const parsed = parseNullTestPredicateRange(codeTokens, 0, codeTokens.length);
  if (!parsed.ok) return null;
  return buildIndexPredicate(parsed.clauses);
}

function normalizePredicateClauses(clauses: readonly IndexNullTestPredicate[]): string[] {
  return clauses
    .map((clause) => `${clause.column}\0${clause.operator}`)
    .toSorted((a, b) => a.localeCompare(b));
}

export function areIndexPredicatesEqual(
  left: IndexPredicate | null,
  right: IndexPredicate | null,
): boolean {
  const leftClauses = flattenIndexPredicate(left);
  const rightClauses = flattenIndexPredicate(right);
  if (leftClauses.length !== rightClauses.length) return false;
  if (leftClauses.length === 0) return true;
  const normLeft = normalizePredicateClauses(leftClauses);
  const normRight = normalizePredicateClauses(rightClauses);
  return normLeft.every((entry, idx) => entry === normRight[idx]);
}

function parseCreateConcurrentIndexStatement(
  file: string,
  stmt: ParsedStatement,
):
  | { readonly ok: true; readonly descriptor: CreateConcurrentIndexDescriptor }
  | { readonly ok: false; readonly diagnostic: MigrationDiagnostic } {
  const { tokens, sql, line } = stmt;
  const fail = (reason: string, atLine: number, suggestion: string) => ({
    ok: false as const,
    diagnostic: {
      file,
      line: atLine,
      kind: "migration_statement_disallowed" as const,
      reason,
      suggestion,
    },
  });

  let idx = 1;
  let unique = false;
  if (isKeyword(tokens[idx], "unique")) {
    unique = true;
    idx += 1;
  }
  if (!isKeyword(tokens[idx], "index")) {
    return fail(
      "Only CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS and DROP INDEX CONCURRENTLY IF EXISTS are allowed in non-transactional migrations",
      line,
      "Move non-index DDL into a separate transactional migration file",
    );
  }
  idx += 1;

  if (!isKeyword(tokens[idx], "concurrently")) {
    return fail(
      "CREATE INDEX in a non-transactional migration must specify CONCURRENTLY",
      tokens[idx]?.line ?? line,
      "Use CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON [schema.]<table> (...)",
    );
  }
  idx += 1;

  if (
    !isKeyword(tokens[idx], "if") ||
    !isKeyword(tokens[idx + 1], "not") ||
    !isKeyword(tokens[idx + 2], "exists")
  ) {
    return fail(
      "CREATE INDEX CONCURRENTLY must include IF NOT EXISTS for restart safety",
      tokens[idx]?.line ?? line,
      "Add IF NOT EXISTS after CONCURRENTLY",
    );
  }
  idx += 3;

  const indexNameToken = tokens[idx];
  if (isKeyword(indexNameToken, "on")) {
    return fail(
      "Unnamed concurrent indexes are not allowed",
      indexNameToken?.line ?? line,
      "Provide an explicit index name after IF NOT EXISTS",
    );
  }
  const indexIdent = parseIdent(indexNameToken);
  if (indexIdent === null || indexNameToken === undefined) {
    return fail(
      "Expected an explicit index name after IF NOT EXISTS",
      indexNameToken?.line ?? line,
      "Provide an explicit index name after IF NOT EXISTS",
    );
  }
  if (!isValidPostgresIdentifier(indexIdent.name)) {
    return fail(
      `Index name "${indexIdent.name}" is invalid or exceeds PostgreSQL's 63-byte limit`,
      indexNameToken.line,
      "Use a valid PostgreSQL identifier of at most 63 UTF-8 bytes",
    );
  }
  idx += 1;

  if (isSymbol(tokens[idx], ".")) {
    return fail(
      "Index name in CREATE INDEX must not be schema-qualified",
      tokens[idx]?.line ?? indexNameToken.line,
      "Qualify the target table instead; PostgreSQL creates the index in the table's schema",
    );
  }

  if (!isKeyword(tokens[idx], "on")) {
    return fail(
      "Expected ON <table_name> after index name",
      tokens[idx]?.line ?? line,
      "Use CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON [schema.]<table> (...)",
    );
  }
  idx += 1;

  if (isKeyword(tokens[idx], "only")) {
    return fail(
      "CREATE INDEX ... ON ONLY is not allowed in concurrent index migrations",
      tokens[idx]?.line ?? line,
      "Target an ordinary table directly with CREATE INDEX CONCURRENTLY IF NOT EXISTS",
    );
  }

  const targetTable = parseQualifiedName(tokens, idx);
  if (!targetTable.ok) {
    return fail(
      targetTable.reason,
      targetTable.line,
      "Specify a valid [schema.]table_name after ON",
    );
  }
  idx = targetTable.nextIndex;

  if (isKeyword(tokens[idx], "using")) {
    const methodToken = tokens[idx + 1];
    const methodIdent = parseIdent(methodToken);
    if (methodIdent === null || methodIdent.name !== "btree") {
      return fail(
        `Unsupported index access method "${methodToken?.raw ?? ""}"; only ordinary btree indexes are supported`,
        methodToken?.line ?? tokens[idx]?.line ?? line,
        "Omit USING or specify USING btree; extend migrationSql.ts and catalog verification together before using other access methods",
      );
    }
    idx += 2;
  }

  if (!isSymbol(tokens[idx], "(")) {
    return fail(
      "Expected parenthesized column list after target table",
      tokens[idx]?.line ?? line,
      "Specify one or more named key columns inside (...)",
    );
  }
  idx += 1;

  const columns: IndexKeyColumn[] = [];
  let closedColumnList = false;
  while (idx < tokens.length) {
    const colToken = tokens[idx];
    if (colToken === undefined) {
      return fail("Unterminated index column list", line, "Close the key column list with ')'");
    }
    if (isSymbol(colToken, "(")) {
      return fail(
        "Expression index keys are not supported in concurrent index migrations",
        colToken.line,
        "Reference plain table columns only; extend migrationSql.ts and catalog verification before adding expression indexes",
      );
    }
    const colIdent = parseIdent(colToken);
    if (colIdent === null) {
      return fail(
        "Expected a named column in the index key list",
        colToken.line,
        "Reference plain table column names in (...)",
      );
    }
    if (!isValidPostgresIdentifier(colIdent.name)) {
      return fail(
        `Column name "${colIdent.name}" is invalid or exceeds PostgreSQL's 63-byte limit`,
        colToken.line,
        "Use a valid column name",
      );
    }
    idx += 1;

    if (isSymbol(tokens[idx], "(")) {
      return fail(
        "Function or expression index keys are not supported in concurrent index migrations",
        tokens[idx]?.line ?? colToken.line,
        "Reference plain table columns only",
      );
    }

    let direction: "asc" | "desc" = "asc";
    let explicitNulls: "first" | "last" | null = null;

    if (isKeyword(tokens[idx], "asc")) {
      direction = "asc";
      idx += 1;
    } else if (isKeyword(tokens[idx], "desc")) {
      direction = "desc";
      idx += 1;
    }

    if (isKeyword(tokens[idx], "nulls")) {
      const nullsDir = tokens[idx + 1];
      if (isKeyword(nullsDir, "first")) {
        explicitNulls = "first";
        idx += 2;
      } else if (isKeyword(nullsDir, "last")) {
        explicitNulls = "last";
        idx += 2;
      } else {
        return fail(
          "Expected FIRST or LAST after NULLS",
          nullsDir?.line ?? tokens[idx]?.line ?? colToken.line,
          "Use NULLS FIRST or NULLS LAST",
        );
      }
    }

    const nulls: "first" | "last" = explicitNulls ?? (direction === "desc" ? "first" : "last");
    columns.push({ column: colIdent.name, direction, nulls });

    if (isSymbol(tokens[idx], ",")) {
      idx += 1;
      if (idx >= tokens.length) {
        return fail(
          "Unterminated index column list after ','",
          tokens[idx - 1]?.line ?? colToken.line,
          "Add the next column name and close the key column list with ')'",
        );
      }
      if (isSymbol(tokens[idx], ")")) {
        return fail(
          "Trailing comma in index column list",
          tokens[idx]?.line ?? colToken.line,
          "Remove the trailing comma before ')'",
        );
      }
      continue;
    }
    if (isSymbol(tokens[idx], ")")) {
      idx += 1;
      closedColumnList = true;
      break;
    }

    if (tokens[idx] === undefined) {
      return fail(
        "Unterminated index column list",
        colToken.line,
        "Close the key column list with ')'",
      );
    }

    return fail(
      `Unsupported index column specification near "${tokens[idx]?.raw ?? ""}" (operator classes, collations, and expressions are not supported)`,
      tokens[idx]?.line ?? colToken.line,
      "Use plain column names with optional ASC/DESC and NULLS FIRST/LAST",
    );
  }

  if (!closedColumnList) {
    return fail("Unterminated index column list", line, "Close the key column list with ')'");
  }

  if (columns.length === 0) {
    return fail(
      "Index column list must contain at least one column",
      line,
      "Specify at least one column name inside (...)",
    );
  }

  let predicate: IndexPredicate | null = null;
  if (idx < tokens.length) {
    const nextTok = tokens[idx];
    if (isKeyword(nextTok, "where")) {
      const parsedPred = parseNullTestPredicateRange(tokens, idx + 1, tokens.length);
      if (!parsedPred.ok) {
        return fail(
          parsedPred.reason,
          parsedPred.line,
          "Restrict WHERE predicates to '<column> IS NULL' and '<column> IS NOT NULL' joined by AND",
        );
      }
      predicate = buildIndexPredicate(parsedPred.clauses);
      idx = tokens.length;
    } else {
      return fail(
        `Unsupported CREATE INDEX clause near "${nextTok?.raw ?? ""}" (INCLUDE, WITH, TABLESPACE, and NULLS NOT DISTINCT are not supported)`,
        nextTok?.line ?? line,
        "Omit unsupported clauses or extend migrationSql.ts and catalog verification together",
      );
    }
  }

  return {
    ok: true,
    descriptor: {
      kind: "create_index",
      unique,
      indexName: indexIdent.name,
      tableSchema: targetTable.schema,
      tableName: targetTable.name,
      method: "btree",
      columns,
      predicate,
      sql,
      line,
    },
  };
}

function parseDropConcurrentIndexStatement(
  file: string,
  stmt: ParsedStatement,
):
  | { readonly ok: true; readonly descriptor: DropConcurrentIndexDescriptor }
  | { readonly ok: false; readonly diagnostic: MigrationDiagnostic } {
  const { tokens, sql, line } = stmt;
  const fail = (reason: string, atLine: number, suggestion: string) => ({
    ok: false as const,
    diagnostic: {
      file,
      line: atLine,
      kind: "migration_statement_disallowed" as const,
      reason,
      suggestion,
    },
  });

  if (!isKeyword(tokens[1], "index")) {
    return fail(
      "Only DROP INDEX CONCURRENTLY IF EXISTS is allowed in non-transactional migrations",
      line,
      "Move other DROP statements into a transactional migration",
    );
  }

  let idx = 2;
  if (!isKeyword(tokens[idx], "concurrently")) {
    return fail(
      "DROP INDEX in a non-transactional migration must specify CONCURRENTLY",
      tokens[idx]?.line ?? line,
      "Use DROP INDEX CONCURRENTLY IF EXISTS [schema.]<index_name>",
    );
  }
  idx += 1;

  if (!isKeyword(tokens[idx], "if") || !isKeyword(tokens[idx + 1], "exists")) {
    return fail(
      "DROP INDEX CONCURRENTLY must include IF EXISTS for restart safety",
      tokens[idx]?.line ?? line,
      "Add IF EXISTS after CONCURRENTLY",
    );
  }
  idx += 2;

  const target = parseQualifiedName(tokens, idx);
  if (!target.ok) {
    return fail(
      target.reason,
      target.line,
      "Specify a single valid [schema.]<index_name> after IF EXISTS",
    );
  }
  idx = target.nextIndex;

  if (idx < tokens.length) {
    const trailing = tokens[idx];
    if (isSymbol(trailing, ",")) {
      return fail(
        "Multi-target DROP INDEX CONCURRENTLY is not allowed",
        trailing?.line ?? line,
        "Split each index removal into its own DROP INDEX CONCURRENTLY IF EXISTS statement",
      );
    }
    if (isKeyword(trailing, "cascade")) {
      return fail(
        "DROP INDEX CONCURRENTLY ... CASCADE is not allowed",
        trailing?.line ?? line,
        "Remove CASCADE and drop only standalone indexes",
      );
    }
    if (isKeyword(trailing, "restrict") && idx + 1 === tokens.length) {
      idx += 1;
    } else {
      return fail(
        `Unexpected token "${trailing?.raw ?? ""}" in DROP INDEX CONCURRENTLY statement`,
        trailing?.line ?? line,
        "Use DROP INDEX CONCURRENTLY IF EXISTS [schema.]<index_name>",
      );
    }
  }

  return {
    ok: true,
    descriptor: {
      kind: "drop_index",
      indexSchema: target.schema,
      indexName: target.name,
      sql,
      line,
    },
  };
}

function tableKey(schema: string | null, name: string): string {
  return `${schema ?? ""}\0${name}`;
}

function detectCreateTableInStatement(tokens: readonly SqlToken[]): {
  readonly unconditional: boolean;
  readonly schema: string | null;
  readonly name: string;
} | null {
  if (!isKeyword(tokens[0], "create")) return null;
  let idx = 1;
  if (isKeyword(tokens[idx], "global") || isKeyword(tokens[idx], "local")) idx += 1;
  if (isKeyword(tokens[idx], "temp") || isKeyword(tokens[idx], "temporary")) {
    idx += 1;
  } else if (isKeyword(tokens[idx], "unlogged")) {
    idx += 1;
  }
  if (!isKeyword(tokens[idx], "table")) return null;
  idx += 1;

  let unconditional = true;
  if (
    isKeyword(tokens[idx], "if") &&
    isKeyword(tokens[idx + 1], "not") &&
    isKeyword(tokens[idx + 2], "exists")
  ) {
    unconditional = false;
    idx += 3;
  }

  const target = parseQualifiedName(tokens, idx);
  if (!target.ok) return null;
  return { unconditional, schema: target.schema, name: target.name };
}

function detectTransactionalCreateIndex(tokens: readonly SqlToken[]): {
  readonly concurrently: boolean;
  readonly tableSchema: string | null;
  readonly tableName: string | null;
} | null {
  if (!isKeyword(tokens[0], "create")) return null;
  let idx = 1;
  if (isKeyword(tokens[idx], "unique")) idx += 1;
  if (!isKeyword(tokens[idx], "index")) return null;
  idx += 1;

  let concurrently = false;
  if (isKeyword(tokens[idx], "concurrently")) {
    concurrently = true;
    idx += 1;
  }

  while (idx < tokens.length && !isKeyword(tokens[idx], "on")) {
    idx += 1;
  }
  if (!isKeyword(tokens[idx], "on")) {
    return { concurrently, tableSchema: null, tableName: null };
  }
  idx += 1;
  if (isKeyword(tokens[idx], "only")) idx += 1;
  const target = parseQualifiedName(tokens, idx);
  if (!target.ok) {
    return { concurrently, tableSchema: null, tableName: null };
  }
  return { concurrently, tableSchema: target.schema, tableName: target.name };
}

function isProceduralBodyStatement(tokens: readonly SqlToken[]): boolean {
  if (isKeyword(tokens[0], "do")) return true;
  if (!isKeyword(tokens[0], "create")) return false;
  let idx = 1;
  if (isKeyword(tokens[idx], "or") && isKeyword(tokens[idx + 1], "replace")) idx += 2;
  return isKeyword(tokens[idx], "function") || isKeyword(tokens[idx], "procedure");
}

function detectBlockingAlterTableIndexDdl(tokens: readonly SqlToken[]): {
  readonly tableSchema: string | null;
  readonly tableName: string | null;
  readonly kind: string;
} | null {
  if (!isKeyword(tokens[0], "alter") || !isKeyword(tokens[1], "table")) return null;
  let idx = 2;
  if (isKeyword(tokens[idx], "if") && isKeyword(tokens[idx + 1], "exists")) {
    idx += 2;
  }
  if (isKeyword(tokens[idx], "only")) {
    idx += 1;
  }
  const target = parseQualifiedName(tokens, idx);
  const tableSchema = target.ok ? target.schema : null;
  const tableName = target.ok ? target.name : null;
  if (target.ok) {
    idx = target.nextIndex;
    if (isSymbol(tokens[idx], "*")) idx += 1;
  }

  const actions: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;
  for (let i = idx; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (isSymbol(tok, "(")) depth += 1;
    else if (isSymbol(tok, ")") && depth > 0) depth -= 1;
    if (depth === 0 && isSymbol(tok, ",")) {
      if (current.length > 0) {
        actions.push(current);
        current = [];
      }
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) {
    actions.push(current);
  }

  for (const action of actions) {
    if (!isKeyword(action[0], "add")) continue;
    let cursor = 1;
    if (isKeyword(action[cursor], "constraint")) {
      const constraintName = parseIdent(action[cursor + 1]);
      if (constraintName === null) {
        return { tableSchema, tableName, kind: "ADD CONSTRAINT" };
      }
      cursor += 2;
    }

    if (isKeyword(action[cursor], "unique")) {
      if (isKeyword(action[cursor + 1], "using") && isKeyword(action[cursor + 2], "index")) {
        continue;
      }
      return { tableSchema, tableName, kind: "ADD UNIQUE" };
    }
    if (isKeyword(action[cursor], "primary") && isKeyword(action[cursor + 1], "key")) {
      if (isKeyword(action[cursor + 2], "using") && isKeyword(action[cursor + 3], "index")) {
        continue;
      }
      return { tableSchema, tableName, kind: "ADD PRIMARY KEY" };
    }
    if (isKeyword(action[cursor], "exclude")) {
      return { tableSchema, tableName, kind: "ADD EXCLUDE" };
    }

    let colDepth = 0;
    for (let i = cursor; i < action.length; i += 1) {
      const tok = action[i];
      if (isSymbol(tok, "(")) colDepth += 1;
      else if (isSymbol(tok, ")") && colDepth > 0) colDepth -= 1;
      if (colDepth !== 0) continue;
      if (isKeyword(tok, "unique")) {
        return { tableSchema, tableName, kind: "ADD COLUMN ... UNIQUE" };
      }
      if (isKeyword(tok, "primary") && isKeyword(action[i + 1], "key")) {
        return { tableSchema, tableName, kind: "ADD COLUMN ... PRIMARY KEY" };
      }
    }
  }

  return null;
}

function isSearchPathMutation(tokens: readonly SqlToken[]): boolean {
  if (isKeyword(tokens[0], "set")) {
    let idx = 1;
    if (isKeyword(tokens[idx], "session") || isKeyword(tokens[idx], "local")) {
      idx += 1;
    }
    if (isKeyword(tokens[idx], "search_path")) {
      return true;
    }
  }
  if (isKeyword(tokens[0], "reset") && isKeyword(tokens[1], "search_path")) {
    return true;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i + 2];
    if (
      isKeyword(tokens[i], "set_config") &&
      isSymbol(tokens[i + 1], "(") &&
      arg?.kind === "string" &&
      arg.value.trim().toLowerCase() === "search_path"
    ) {
      return true;
    }
  }
  return false;
}

function containsIndexDdlTokens(source: string, depth = 0): boolean {
  const lexed = tokenizeSql(source);
  if (!lexed.ok) {
    return /\b(?:create\s+(?:unique\s+)?index|drop\s+index|reindex|cluster|alter\s+table\b[\s\S]*\b(?:unique|primary\s+key|exclude))\b/i.test(
      source,
    );
  }
  const code = lexed.tokens.filter((t) => t.kind !== "line_comment" && t.kind !== "block_comment");
  for (let i = 0; i < code.length; i += 1) {
    const token = code[i];
    if (isKeyword(token, "create")) {
      if (isKeyword(code[i + 1], "index")) return true;
      if (isKeyword(code[i + 1], "unique") && isKeyword(code[i + 2], "index")) return true;
    }
    if (isKeyword(token, "drop") && isKeyword(code[i + 1], "index")) return true;
    if (isKeyword(token, "reindex") || isKeyword(token, "cluster")) return true;
    if (isKeyword(token, "alter") && isKeyword(code[i + 1], "table")) {
      const end = code.findIndex((tok, pos) => pos > i && isSymbol(tok, ";"));
      const slice = end === -1 ? code.slice(i) : code.slice(i, end);
      if (detectBlockingAlterTableIndexDdl(slice) !== null) return true;
    }
    if (
      depth < 3 &&
      token !== undefined &&
      (token.kind === "string" || token.kind === "dollar_string") &&
      containsIndexDdlTokens(token.value, depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

function checkDirectives(
  file: string,
  normalizedSource: string,
  tokens: readonly SqlToken[],
): {
  readonly mode: "transactional" | "no-transaction";
  readonly diagnostics: MigrationDiagnostic[];
} {
  const diagnostics: MigrationDiagnostic[] = [];
  const firstLine = normalizedSource.split("\n", 1)[0] ?? "";
  let mode: "transactional" | "no-transaction" = "transactional";

  if (firstLine === NO_TRANSACTION_DIRECTIVE) {
    mode = "no-transaction";
  } else if (/^\s*--\s*migration\s*:/i.test(firstLine)) {
    diagnostics.push({
      file,
      line: 1,
      kind: "invalid_migration_directive",
      reason: `Malformed or unknown migration directive on line 1: "${firstLine.trim()}"`,
      suggestion: `Use the exact first-line directive "${NO_TRANSACTION_DIRECTIVE}" with no leading or trailing characters`,
    });
  }

  for (const token of tokens) {
    if (token.kind === "line_comment") {
      if (!/^--\s*migration\s*:/i.test(token.raw)) continue;
      if (token.line === 1 && token.start === 0) {
        if (token.raw !== NO_TRANSACTION_DIRECTIVE && diagnostics.length === 0) {
          diagnostics.push({
            file,
            line: 1,
            kind: "invalid_migration_directive",
            reason: `Malformed or unknown migration directive on line 1: "${token.raw}"`,
            suggestion: `Use the exact first-line directive "${NO_TRANSACTION_DIRECTIVE}"`,
          });
        }
        continue;
      }
      diagnostics.push({
        file,
        line: token.line,
        kind: "invalid_migration_directive",
        reason:
          mode === "no-transaction"
            ? "Duplicate migration directive"
            : "Migration directive must appear on line 1 without leading whitespace",
        suggestion: `Place "${NO_TRANSACTION_DIRECTIVE}" once on line 1 at column 1`,
      });
    } else if (token.kind === "block_comment") {
      if (/^\/\*\s*migration\s*:/i.test(token.raw)) {
        diagnostics.push({
          file,
          line: token.line,
          kind: "invalid_migration_directive",
          reason: "Migration directive cannot be written inside a block comment",
          suggestion: `Use the exact line-1 directive "${NO_TRANSACTION_DIRECTIVE}"`,
        });
      }
    }
  }

  return { mode, diagnostics };
}

export function parseMigrationSql(file: string, rawSql: string): MigrationParseResult {
  if (rawSql.startsWith("\uFEFF")) {
    return {
      ok: false,
      diagnostics: [
        {
          file,
          line: 1,
          kind: "invalid_migration_directive",
          reason: "UTF-8 BOM is not allowed in migration files",
          suggestion: "Save the migration file as UTF-8 without a byte order mark",
        },
      ],
    };
  }

  const normalized = normalizeLineEndings(rawSql);
  const lexed = tokenizeSql(normalized);
  if (!lexed.ok) {
    return {
      ok: false,
      diagnostics: [
        {
          file,
          line: lexed.line,
          kind: "migration_statement_disallowed",
          reason: lexed.reason,
          suggestion: "Fix the unterminated SQL lexical construct before running the migration",
        },
      ],
    };
  }

  const directiveCheck = checkDirectives(file, normalized, lexed.tokens);
  const diagnostics: MigrationDiagnostic[] = [...directiveCheck.diagnostics];
  const statements = splitStatements(normalized, lexed.tokens);

  if (statements.length === 0) {
    diagnostics.push({
      file,
      line: 1,
      kind: "migration_statement_disallowed",
      reason:
        directiveCheck.mode === "no-transaction"
          ? "Non-transactional migration contains no SQL statements"
          : "Migration contains no SQL statements",
      suggestion:
        directiveCheck.mode === "no-transaction"
          ? "Add at least one CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS or DROP INDEX CONCURRENTLY IF EXISTS statement"
          : "Add valid SQL statements to the migration file",
    });
    return { ok: false, diagnostics };
  }

  if (directiveCheck.mode === "no-transaction") {
    const descriptors: ConcurrentMigrationStatement[] = [];
    const seenTargets: Array<{
      readonly schema: string | null;
      readonly name: string;
      readonly line: number;
    }> = [];

    for (const stmt of statements) {
      if (isTransactionControlStatement(stmt.tokens)) {
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason: "Transaction-control statements are not allowed in non-transactional migrations",
          suggestion:
            "Remove BEGIN/COMMIT/ROLLBACK/SAVEPOINT; each statement runs in autocommit mode",
        });
        continue;
      }
      if (isSessionManagementStatement(stmt.tokens)) {
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason: "Session-management statements are not allowed in non-transactional migrations",
          suggestion:
            "Remove SET/RESET/DISCARD statements; the migration runner manages session timeouts",
        });
        continue;
      }

      if (isKeyword(stmt.tokens[0], "create")) {
        const parsed = parseCreateConcurrentIndexStatement(file, stmt);
        if (!parsed.ok) {
          diagnostics.push(parsed.diagnostic);
          continue;
        }
        const desc = parsed.descriptor;
        const conflict = seenTargets.find(
          (prev) =>
            prev.name === desc.indexName &&
            (prev.schema === desc.tableSchema || prev.schema === null || desc.tableSchema === null),
        );
        if (conflict !== undefined) {
          diagnostics.push({
            file,
            line: desc.line,
            kind: "migration_statement_disallowed",
            reason: `Duplicate or conflicting operation on index "${desc.indexName}" (previously referenced on line ${conflict.line})`,
            suggestion:
              "Split index replacement or repeated target operations into separate migration files",
          });
          continue;
        }
        seenTargets.push({ schema: desc.tableSchema, name: desc.indexName, line: desc.line });
        descriptors.push(desc);
        continue;
      }

      if (isKeyword(stmt.tokens[0], "drop")) {
        const parsed = parseDropConcurrentIndexStatement(file, stmt);
        if (!parsed.ok) {
          diagnostics.push(parsed.diagnostic);
          continue;
        }
        const desc = parsed.descriptor;
        const conflict = seenTargets.find(
          (prev) =>
            prev.name === desc.indexName &&
            (prev.schema === desc.indexSchema || prev.schema === null || desc.indexSchema === null),
        );
        if (conflict !== undefined) {
          diagnostics.push({
            file,
            line: desc.line,
            kind: "migration_statement_disallowed",
            reason: `Duplicate or conflicting operation on index "${desc.indexName}" (previously referenced on line ${conflict.line})`,
            suggestion:
              "Split index replacement or repeated target operations into separate migration files",
          });
          continue;
        }
        seenTargets.push({ schema: desc.indexSchema, name: desc.indexName, line: desc.line });
        descriptors.push(desc);
        continue;
      }

      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: `Statement starting with "${stmt.tokens[0]?.raw ?? ""}" is not allowed in a non-transactional migration`,
        suggestion:
          "Use only CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS or DROP INDEX CONCURRENTLY IF EXISTS in -- migration: no-transaction files",
      });
    }

    if (diagnostics.length > 0) {
      return { ok: false, diagnostics };
    }

    return {
      ok: true,
      migration: {
        mode: "no-transaction",
        file,
        statements: descriptors,
      },
    };
  }

  const numericPrefixMatch = /^(\d{3,})_/.exec(file);
  const fileNumber = numericPrefixMatch?.[1] != null ? Number(numericPrefixMatch[1]) : null;
  const strictDdlPolicy =
    fileNumber !== null &&
    Number.isSafeInteger(fileNumber) &&
    fileNumber >= STRICT_DDL_MIGRATION_MIN_NUMBER;
  const createdTables = new Set<string>();
  let sawLockingAlterTable = false;
  let sawNotValidConstraint = false;
  let sawValidateConstraint = false;
  for (const stmt of statements) {
    if (isTransactionControlStatement(stmt.tokens)) {
      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: "Explicit transaction-control statements are not allowed in migrations",
        suggestion:
          "Remove BEGIN/COMMIT/ROLLBACK/SAVEPOINT; the migration runner owns the transaction",
      });
      continue;
    }

    const createdTable = detectCreateTableInStatement(stmt.tokens);
    if (createdTable !== null) {
      if (createdTable.unconditional) {
        createdTables.add(tableKey(createdTable.schema, createdTable.name));
      }
      continue;
    }

    const createIndex = detectTransactionalCreateIndex(stmt.tokens);
    if (createIndex !== null) {
      if (createIndex.concurrently) {
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason: "CREATE INDEX CONCURRENTLY cannot run inside a transactional migration",
          suggestion: `Move this statement into a separate migration starting with "${NO_TRANSACTION_DIRECTIVE}" on line 1`,
        });
        continue;
      }
      if (
        createIndex.tableName === null ||
        !createdTables.has(tableKey(createIndex.tableSchema, createIndex.tableName))
      ) {
        const targetLabel =
          createIndex.tableName === null
            ? "unknown table"
            : createIndex.tableSchema !== null
              ? `${createIndex.tableSchema}.${createIndex.tableName}`
              : createIndex.tableName;
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason: `Ordinary CREATE INDEX on "${targetLabel}" is not allowed unless that table was unconditionally created earlier in the same migration`,
          suggestion: `Move the index into a separate migration starting with "${NO_TRANSACTION_DIRECTIVE}" and use CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS`,
        });
      }
      continue;
    }

    if (isKeyword(stmt.tokens[0], "drop") && isKeyword(stmt.tokens[1], "index")) {
      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: "DROP INDEX is not allowed in transactional migrations",
        suggestion: `Move this removal into a separate migration starting with "${NO_TRANSACTION_DIRECTIVE}" and use DROP INDEX CONCURRENTLY IF EXISTS`,
      });
      continue;
    }

    if (isKeyword(stmt.tokens[0], "reindex")) {
      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: "REINDEX is not allowed in transactional migrations",
        suggestion:
          "Rebuild indexes outside transactional migrations without blocking table writes",
      });
      continue;
    }

    if (isKeyword(stmt.tokens[0], "cluster")) {
      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: "CLUSTER is not allowed in transactional migrations",
        suggestion:
          "Avoid CLUSTER in migrations because it locks the table and rebuilds all indexes",
      });
      continue;
    }

    if (isSearchPathMutation(stmt.tokens)) {
      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: "Mutating search_path is not allowed in transactional migrations",
        suggestion:
          "Use explicit schema qualification instead of SET search_path or set_config('search_path', ...)",
      });
      continue;
    }

    if (strictDdlPolicy) {
      if (isKeyword(stmt.tokens[0], "lock")) {
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason: "LOCK TABLE is not allowed in migrations >= 056",
          suggestion:
            "Use non-blocking DDL (NOT VALID + separate VALIDATE, CONCURRENTLY) instead of LOCK TABLE",
        });
        continue;
      }

      if (
        (isKeyword(stmt.tokens[0], "alter") && isKeyword(stmt.tokens[1], "system")) ||
        ((isKeyword(stmt.tokens[0], "create") || isKeyword(stmt.tokens[0], "drop")) &&
          (isKeyword(stmt.tokens[1], "database") || isKeyword(stmt.tokens[1], "role")))
      ) {
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason:
            "Cluster-level DDL (ALTER SYSTEM / DATABASE / ROLE) is not allowed in migrations >= 056",
          suggestion: "Manage cluster settings and roles outside application schema migrations",
        });
        continue;
      }

      const isDml =
        isKeyword(stmt.tokens[0], "update") ||
        isKeyword(stmt.tokens[0], "insert") ||
        isKeyword(stmt.tokens[0], "delete");
      if (isDml && sawLockingAlterTable) {
        diagnostics.push({
          file,
          line: stmt.line,
          kind: "migration_statement_disallowed",
          reason:
            "DML after a locking ALTER TABLE in the same transaction extends ACCESS EXCLUSIVE lock hold time",
          suggestion: "Split the schema change and batched backfill into separate migrations",
        });
      }

      if (isKeyword(stmt.tokens[0], "alter") && isKeyword(stmt.tokens[1], "table")) {
        let targetIdx = 2;
        if (
          isKeyword(stmt.tokens[targetIdx], "if") &&
          isKeyword(stmt.tokens[targetIdx + 1], "exists")
        ) {
          targetIdx += 2;
        }
        if (isKeyword(stmt.tokens[targetIdx], "only")) {
          targetIdx += 1;
        }
        const parsedTarget = parseQualifiedName(stmt.tokens, targetIdx);
        const isExistingTable =
          !parsedTarget.ok || !createdTables.has(tableKey(parsedTarget.schema, parsedTarget.name));
        const hasValidate = stmt.tokens.some(
          (tok, idx) => isKeyword(tok, "validate") && isKeyword(stmt.tokens[idx + 1], "constraint"),
        );
        const hasNotValid = stmt.tokens.some(
          (tok, idx) => isKeyword(tok, "not") && isKeyword(stmt.tokens[idx + 1], "valid"),
        );
        if (hasValidate) sawValidateConstraint = true;
        if (hasNotValid) sawNotValidConstraint = true;
        if (sawNotValidConstraint && sawValidateConstraint) {
          diagnostics.push({
            file,
            line: stmt.line,
            kind: "migration_statement_disallowed",
            reason:
              "ADD CONSTRAINT ... NOT VALID and VALIDATE CONSTRAINT must not run in the same migration transaction",
            suggestion:
              "Commit NOT VALID in one migration and run VALIDATE CONSTRAINT in a following migration",
          });
        }
        if (isExistingTable && !hasValidate) {
          sawLockingAlterTable = true;
          const addsCheckOrFk = stmt.tokens.some(
            (tok, idx) =>
              isKeyword(tok, "add") &&
              (isKeyword(stmt.tokens[idx + 1], "constraint") ||
                isKeyword(stmt.tokens[idx + 1], "check") ||
                isKeyword(stmt.tokens[idx + 1], "foreign")) &&
              stmt.tokens
                .slice(idx + 1)
                .some(
                  (inner, offset) =>
                    isKeyword(inner, "check") ||
                    (isKeyword(inner, "foreign") &&
                      isKeyword(stmt.tokens[idx + 1 + offset + 1], "key")),
                ),
          );
          if (addsCheckOrFk && !hasNotValid) {
            diagnostics.push({
              file,
              line: stmt.line,
              kind: "migration_statement_disallowed",
              reason:
                "Adding a validated CHECK or FOREIGN KEY constraint on an existing table blocks concurrent writes",
              suggestion:
                "Add the constraint with NOT VALID first, then run VALIDATE CONSTRAINT in a later migration",
            });
          }
        }
      }
    }

    const alterIndexDdl = detectBlockingAlterTableIndexDdl(stmt.tokens);
    if (
      alterIndexDdl !== null &&
      (alterIndexDdl.tableName === null ||
        !createdTables.has(tableKey(alterIndexDdl.tableSchema, alterIndexDdl.tableName)))
    ) {
      const targetLabel =
        alterIndexDdl.tableName === null
          ? "unknown table"
          : alterIndexDdl.tableSchema !== null
            ? `${alterIndexDdl.tableSchema}.${alterIndexDdl.tableName}`
            : alterIndexDdl.tableName;
      diagnostics.push({
        file,
        line: stmt.line,
        kind: "migration_statement_disallowed",
        reason: `ALTER TABLE ${alterIndexDdl.kind} on "${targetLabel}" builds an index synchronously unless that table was unconditionally created earlier in the same migration`,
        suggestion: `Build the index first in a "${NO_TRANSACTION_DIRECTIVE}" migration and attach it with ADD CONSTRAINT ... USING INDEX`,
      });
      continue;
    }

    if (isProceduralBodyStatement(stmt.tokens)) {
      for (const token of stmt.tokens) {
        if (
          (token.kind === "dollar_string" || token.kind === "string") &&
          containsIndexDdlTokens(token.value)
        ) {
          diagnostics.push({
            file,
            line: token.line,
            kind: "migration_statement_disallowed",
            reason: "Procedural or dynamic index DDL is not allowed in migrations",
            suggestion: `Author index changes explicitly in a "${NO_TRANSACTION_DIRECTIVE}" migration instead of inside DO/FUNCTION/PROCEDURE bodies`,
          });
          break;
        }
      }
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  return {
    ok: true,
    migration: {
      mode: "transactional",
      file,
      sql: rawSql,
      statementCount: statements.length,
    },
  };
}

export function formatMigrationDiagnostics(diagnostics: readonly MigrationDiagnostic[]): string {
  return diagnostics
    .map((diag) => `${diag.file}:${diag.line}: ${diag.reason}. ${diag.suggestion}`)
    .join("\n");
}
