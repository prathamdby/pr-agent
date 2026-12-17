import {
  LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE,
  LOCAL_WORKSPACE_MAX_FILE_BYTES,
  LOCAL_WORKSPACE_SEARCH_MAX_MATCHES,
  LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES,
  LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS,
  LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_SYMBOLS,
  LOCAL_WORKSPACE_SYMBOL_INDEX_READ_CONCURRENCY,
} from "../settings/index.ts";
import type { GitGrepWorkspaceParams, GitGrepWorkspaceResult } from "./repositoryReader.ts";

export type WorkspaceFileSearchParams = {
  readonly query: string;
  readonly maxResults: number;
  readonly paths?: readonly string[];
};

export type WorkspaceFileSearchResult = {
  readonly paths: readonly string[];
  readonly truncated: boolean;
};

export type SymbolKind = "function" | "class" | "type" | "variable";
export type SymbolIndexEntry = {
  readonly path: string;
  readonly line: number;
  readonly kind: SymbolKind;
};
export type PathSymbolEntry = {
  readonly name: string;
  readonly line: number;
  readonly kind: SymbolKind;
};
export type SymbolIndex = {
  readonly byName: ReadonlyMap<string, readonly SymbolIndexEntry[]>;
  readonly byPath: ReadonlyMap<string, readonly PathSymbolEntry[]>;
  readonly symbolCount: number;
};
export type SymbolIndexStatus =
  | { readonly available: true; readonly symbolCount: number }
  | { readonly available: false; readonly building?: boolean };
export type SymbolIndexReadFile = (path: string) => Promise<string | null>;

type WorkspaceSearchMatch = GitGrepWorkspaceResult["matches"][number];

const INDEXABLE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);
const TS_DECL =
  /^\s*(?:export\s+)?(?:(?:async\s+)?(function)|(class)|(interface|type)|(const|let|var))\s+([A-Za-z_$][\w$]*)\b/;
const PY_DECL = /^\s*(?:(?:async\s+)?(def)|(class))\s+([A-Za-z_][\w]*)\b/;

function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(dot).toLowerCase() : "";
}

export function isIndexableSourcePath(path: string): boolean {
  return INDEXABLE_EXTENSIONS.has(extensionOf(path));
}

export async function buildSymbolIndex(
  paths: readonly string[],
  readFile: SymbolIndexReadFile,
  options?: {
    readonly maxSymbols?: number;
    readonly maxFileBytes?: number;
    readonly readConcurrency?: number;
    readonly signal?: AbortSignal;
  },
): Promise<SymbolIndex> {
  const maxSymbols = options?.maxSymbols ?? LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_SYMBOLS;
  const maxFileBytes = options?.maxFileBytes ?? LOCAL_WORKSPACE_MAX_FILE_BYTES;
  const readConcurrency = Math.max(
    1,
    options?.readConcurrency ?? LOCAL_WORKSPACE_SYMBOL_INDEX_READ_CONCURRENCY,
  );
  const byName = new Map<string, SymbolIndexEntry[]>();
  const byPath = new Map<string, PathSymbolEntry[]>();
  let symbolCount = 0;
  const indexable = paths.filter(isIndexableSourcePath);

  for (let offset = 0; offset < indexable.length; offset += readConcurrency) {
    if (options?.signal?.aborted || symbolCount >= maxSymbols) break;
    const loaded = await Promise.all(
      indexable.slice(offset, offset + readConcurrency).map(async (path) => ({
        path,
        content: await readFile(path),
      })),
    );
    for (const { path, content } of loaded) {
      if (options?.signal?.aborted || symbolCount >= maxSymbols) break;
      if (content == null || Buffer.byteLength(content, "utf8") > maxFileBytes) continue;
      const isPython = extensionOf(path) === ".py";
      const lines = content.split("\n");
      for (let i = 0; i < lines.length && symbolCount < maxSymbols; i += 1) {
        const line = lines[i] ?? "";
        let name: string | undefined;
        let kind: SymbolKind | undefined;
        if (isPython) {
          const m = PY_DECL.exec(line);
          if (m?.[3]) {
            name = m[3];
            kind = m[1] ? "function" : "class";
          }
        } else {
          const m = TS_DECL.exec(line);
          if (m?.[5]) {
            name = m[5];
            kind = m[1] ? "function" : m[2] ? "class" : m[3] ? "type" : "variable";
          }
        }
        if (!name || !kind) continue;
        const lineNumber = i + 1;
        const list = byName.get(name);
        const entry: SymbolIndexEntry = { path, line: lineNumber, kind };
        if (list) list.push(entry);
        else byName.set(name, [entry]);
        const pathList = byPath.get(path);
        const pathEntry: PathSymbolEntry = { name, line: lineNumber, kind };
        if (pathList) pathList.push(pathEntry);
        else byPath.set(path, [pathEntry]);
        symbolCount += 1;
      }
    }
  }
  return { byName, byPath, symbolCount };
}

export function querySymbolIndex(
  index: SymbolIndex | null | undefined,
  name: string,
  maxResults = LOCAL_WORKSPACE_SYMBOL_INDEX_MAX_RESULTS,
): readonly SymbolIndexEntry[] {
  return index && name ? (index.byName.get(name) ?? []).slice(0, maxResults) : [];
}

export function querySymbolsInFile(
  index: SymbolIndex | null | undefined,
  path: string,
): readonly PathSymbolEntry[] {
  if (!index || !path) return [];
  return index.byPath.get(path.replace(/^\.\//, "")) ?? [];
}

export function symbolIndexStatus(
  index: SymbolIndex | null | undefined,
  building = false,
): SymbolIndexStatus {
  if (index) return { available: true, symbolCount: index.symbolCount };
  return building ? { available: false, building: true } : { available: false };
}

export function rankPathsByQuery(query: string, paths: readonly string[]): string[] {
  const needle = query.toLowerCase();
  const scored: { path: string; tier: number }[] = [];
  for (const path of paths) {
    const haystack = path.toLowerCase();
    const basename = haystack.slice(haystack.lastIndexOf("/") + 1);
    let tier = -1;
    if (basename.includes(needle)) tier = 2;
    else if (haystack.includes(needle)) tier = 1;
    else {
      let at = 0;
      for (const char of haystack) if (char === needle[at]) at += 1;
      if (at === needle.length) tier = 0;
    }
    if (tier >= 0) scored.push({ path, tier });
  }
  scored.sort(
    (a, b) => b.tier - a.tier || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
  return scored.map((entry) => entry.path);
}

function computeExcludePaths(
  sortedCheckoutPaths: readonly string[],
  allowedPaths: readonly string[],
): string[] | null {
  if (
    allowedPaths.length === 0 ||
    allowedPaths.length >= sortedCheckoutPaths.length ||
    sortedCheckoutPaths.length - allowedPaths.length > LOCAL_WORKSPACE_GREP_PATHSPEC_CHUNK_SIZE
  ) {
    return null;
  }
  const excluded: string[] = [];
  let allowedIdx = 0;
  for (const checkoutPath of sortedCheckoutPaths) {
    if (allowedIdx < allowedPaths.length && allowedPaths[allowedIdx] === checkoutPath) {
      allowedIdx += 1;
    } else {
      excluded.push(checkoutPath);
    }
  }
  if (allowedIdx !== allowedPaths.length) return null;
  return excluded.length < allowedPaths.length ? excluded : null;
}

export function createWorkspaceSearch(params: {
  readonly sortedCheckoutPaths: readonly string[];
  readonly gitGrep: (params: GitGrepWorkspaceParams) => Promise<GitGrepWorkspaceResult>;
}): {
  readonly search: (params: GitGrepWorkspaceParams) => Promise<GitGrepWorkspaceResult>;
  readonly findFiles: (params: WorkspaceFileSearchParams) => Promise<WorkspaceFileSearchResult>;
} {
  const { sortedCheckoutPaths, gitGrep } = params;
  return {
    async search(input) {
      const maxResults = Math.min(input.maxResults, LOCAL_WORKSPACE_SEARCH_MAX_MATCHES);
      const maxOutputBytes = Math.min(
        input.maxOutputBytes ?? LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES,
        LOCAL_WORKSPACE_SEARCH_MAX_TOTAL_BYTES,
      );
      const excludePaths =
        input.paths !== undefined && input.excludePaths === undefined
          ? computeExcludePaths(sortedCheckoutPaths, input.paths)
          : null;
      const grepInput =
        excludePaths !== null
          ? {
              query: input.query,
              ...(input.queries !== undefined ? { queries: input.queries } : {}),
              maxResults,
              maxOutputBytes,
              excludePaths,
            }
          : { ...input, maxResults, maxOutputBytes };
      const raw = await gitGrep(grepInput);
      const matches: WorkspaceSearchMatch[] = [];
      let outputBytes = 0;
      let truncated = raw.truncated;
      for (const match of raw.matches) {
        const nextBytes =
          outputBytes +
          Buffer.byteLength(match.path) +
          String(match.line).length +
          Buffer.byteLength(match.text) +
          3;
        if (matches.length >= maxResults || nextBytes > maxOutputBytes) {
          truncated = true;
          break;
        }
        outputBytes = nextBytes;
        matches.push(match);
      }
      return { matches, truncated };
    },
    async findFiles(request) {
      const ranked = rankPathsByQuery(request.query, request.paths ?? sortedCheckoutPaths);
      return {
        paths: ranked.slice(0, request.maxResults),
        truncated: ranked.length > request.maxResults,
      };
    },
  };
}
