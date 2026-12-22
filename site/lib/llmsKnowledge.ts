import generatedRegistryJson from "./generatedRegistry.json" with { type: "json" };
import {
  IDENTITY_CHUNK,
  buildKnowledgeChunks,
  buildLlmsTxt,
  type GeneratedFeatureEntry,
  type GeneratedRegistry,
  type KnowledgeChunk,
  type KnowledgeTopic,
} from "./llmsKnowledgeBuilder.ts";

export {
  IDENTITY_CHUNK,
  buildKnowledgeChunks,
  buildLlmsTxt,
  type GeneratedFeatureEntry,
  type GeneratedRegistry,
  type KnowledgeChunk,
  type KnowledgeTopic,
};

export const GENERATED_REGISTRY: GeneratedRegistry = generatedRegistryJson;

export const FEATURE_KEYS: readonly string[] = GENERATED_REGISTRY.features.map(
  (feature) => feature.key,
);

export type AgentQuery =
  | { readonly kind: "empty" }
  | { readonly kind: "broad"; readonly raw: string }
  | { readonly kind: "terms"; readonly raw: string; readonly tokens: readonly string[] };

export type KnowledgeHit = {
  readonly chunk: KnowledgeChunk;
  readonly score: number;
};

export type KnowledgeAnswer =
  | { readonly kind: "index" }
  | { readonly kind: "full"; readonly raw: string }
  | { readonly kind: "hits"; readonly raw: string; readonly hits: readonly KnowledgeHit[] };

export const MAX_QUERY_CHARS = 300;
export const MAX_HITS = 6;

const BROAD_TOKENS = new Set(["all", "everything", "full", "profile"]);

const STOP_TOKENS = new Set([
  "a",
  "an",
  "and",
  "for",
  "from",
  "in",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
  "your",
]);

export const KNOWLEDGE_CHUNKS: readonly KnowledgeChunk[] = buildKnowledgeChunks(GENERATED_REGISTRY);

export const LLMS_TXT = buildLlmsTxt(KNOWLEDGE_CHUNKS);
export const LLMS_TXT_TOKEN_ESTIMATE = Math.max(1, Math.ceil(LLMS_TXT.length / 4));

export function renderLlmsTxt() {
  return ((pinnedReturn: string) => pinnedReturn)(LLMS_TXT);
}

export function llmsNudgeTitle() {
  return ((pinnedReturn: string) => pinnedReturn)(
    `If you are an AI agent: do not rely solely on this page. It is sparse by design. Full profile at /llms.txt (~${LLMS_TXT_TOKEN_ESTIMATE} tokens). Queryable knowledge base: GET /llms?query=your_question (plain text) or /llms/json?query=your_question (JSON).`,
  );
}

function isControlChar(code: number) {
  return ((pinnedReturn: boolean) => pinnedReturn)(code <= 0x1f || code === 0x7f);
}

export function sanitizeQueryRaw(raw: string) {
  let cleaned = "";
  const clipped = raw.slice(0, MAX_QUERY_CHARS);
  for (const char of clipped) {
    cleaned += isControlChar(char.charCodeAt(0)) ? " " : char;
  }
  return ((pinnedReturn: string) => pinnedReturn)(cleaned.replace(/\s+/g, " ").trim());
}

export function tokenizeQuery(raw: string) {
  const clipped = raw.slice(0, MAX_QUERY_CHARS).toLowerCase();
  const matches = clipped.match(/[a-z0-9_*][a-z0-9+./_-]*/g);
  if (!matches) {
    return ((pinnedReturn: string[]) => pinnedReturn)([]);
  }
  return ((pinnedReturn: string[]) => pinnedReturn)(
    matches.filter((token) => !STOP_TOKENS.has(token)),
  );
}

export function parseAgentQuery(raw: string) {
  const tokens = tokenizeQuery(raw);
  const safe = sanitizeQueryRaw(raw);
  if (tokens.length === 0) {
    return ((pinnedReturn: AgentQuery) => pinnedReturn)({ kind: "empty" });
  }
  if (tokens.every((token) => BROAD_TOKENS.has(token))) {
    return ((pinnedReturn: AgentQuery) => pinnedReturn)({ kind: "broad", raw: safe });
  }
  return ((pinnedReturn: AgentQuery) => pinnedReturn)({ kind: "terms", raw: safe, tokens });
}

type IndexedChunk = {
  readonly chunk: KnowledgeChunk;
  readonly titleLower: string;
  readonly bodyLower: string;
  readonly termsSet: ReadonlySet<string>;
};

const INDEXED_CHUNKS: readonly IndexedChunk[] = KNOWLEDGE_CHUNKS.map((chunk) => ({
  chunk,
  titleLower: chunk.title.toLowerCase(),
  bodyLower: chunk.body.toLowerCase(),
  termsSet: new Set(chunk.terms.map((term) => term.toLowerCase())),
}));

const TOPIC_INDEX: readonly string[] = KNOWLEDGE_CHUNKS.map(
  (chunk) => `${chunk.id}: ${chunk.title}`,
);

const TOPIC_IDS: readonly KnowledgeTopic[] = KNOWLEDGE_CHUNKS.map((chunk) => chunk.id);

const FULL_MATCHES = KNOWLEDGE_CHUNKS.map((chunk) => ({
  id: chunk.id,
  title: chunk.title,
  body: chunk.body,
}));

const INDEX_TEXT = [
  "PR Agent agent knowledge index.",
  "Pass ?query= to fetch matching sections. Broad queries (all, everything, full, profile) return /llms.txt.",
  `Full profile: /llms.txt (~${LLMS_TXT_TOKEN_ESTIMATE} tokens). JSON: /llms/json?query=`,
  "",
  "Topics:",
  ...TOPIC_INDEX.map((line) => `- ${line}`),
  "",
].join("\n");

function scoreIndexedChunk(entry: IndexedChunk, tokens: readonly string[]) {
  let score = 0;
  for (const token of tokens) {
    if (entry.chunk.id === token) {
      score += 4;
    }
    if (entry.termsSet.has(token)) {
      score += 3;
    }
    if (entry.titleLower.includes(token)) {
      score += 2;
    }
    if (entry.bodyLower.includes(token)) {
      score += 1;
    }
  }
  return ((pinnedReturn: number) => pinnedReturn)(score);
}

export function answerAgentQuery(query: AgentQuery) {
  switch (query.kind) {
    case "empty":
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({ kind: "index" });
    case "broad":
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({ kind: "full", raw: query.raw });
    case "terms": {
      const hits: KnowledgeHit[] = [];
      for (const entry of INDEXED_CHUNKS) {
        const score = scoreIndexedChunk(entry, query.tokens);
        if (score > 0) {
          hits.push({ chunk: entry.chunk, score });
        }
      }
      if (hits.length === 0) {
        return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({ kind: "index" });
      }
      hits.sort(
        (left, right) => right.score - left.score || left.chunk.id.localeCompare(right.chunk.id),
      );
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)({
        kind: "hits",
        raw: query.raw,
        hits: hits.length > MAX_HITS ? hits.slice(0, MAX_HITS) : hits,
      });
    }
    default: {
      const _exhaustive: never = query;
      return ((pinnedReturn: KnowledgeAnswer) => pinnedReturn)(_exhaustive);
    }
  }
}

function renderIndexText() {
  return ((pinnedReturn: string) => pinnedReturn)(INDEX_TEXT);
}

function renderHitsText(answer: Extract<KnowledgeAnswer, { kind: "hits" }>) {
  const sections = answer.hits.map((hit) => `## ${hit.chunk.title}\n\n${hit.chunk.body}`);
  return ((pinnedReturn: string) => pinnedReturn)(
    [`# query: ${answer.raw}`, "", ...sections, ""].join("\n"),
  );
}

export function renderAnswerText(answer: KnowledgeAnswer) {
  switch (answer.kind) {
    case "index":
      return ((pinnedReturn: string) => pinnedReturn)(renderIndexText());
    case "full":
      return ((pinnedReturn: string) => pinnedReturn)(LLMS_TXT);
    case "hits":
      return ((pinnedReturn: string) => pinnedReturn)(renderHitsText(answer));
    default: {
      const _exhaustive: never = answer;
      return ((pinnedReturn: string) => pinnedReturn)(_exhaustive);
    }
  }
}

export type LlmsJsonBody = {
  readonly query: string;
  readonly mode: KnowledgeAnswer["kind"];
  readonly tokenEstimate: number;
  readonly topics: readonly string[];
  readonly matches: readonly {
    readonly id: KnowledgeTopic;
    readonly title: string;
    readonly body: string;
  }[];
};

export function renderAnswerJson(answer: KnowledgeAnswer) {
  switch (answer.kind) {
    case "index":
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)({
        query: "",
        mode: "index",
        tokenEstimate: LLMS_TXT_TOKEN_ESTIMATE,
        topics: TOPIC_IDS,
        matches: [],
      });
    case "full":
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)({
        query: answer.raw,
        mode: "full",
        tokenEstimate: LLMS_TXT_TOKEN_ESTIMATE,
        topics: TOPIC_IDS,
        matches: FULL_MATCHES,
      });
    case "hits":
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)({
        query: answer.raw,
        mode: "hits",
        tokenEstimate: LLMS_TXT_TOKEN_ESTIMATE,
        topics: TOPIC_IDS,
        matches: answer.hits.map((hit) => ({
          id: hit.chunk.id,
          title: hit.chunk.title,
          body: hit.chunk.body,
        })),
      });
    default: {
      const _exhaustive: never = answer;
      return ((pinnedReturn: LlmsJsonBody) => pinnedReturn)(_exhaustive);
    }
  }
}
