import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LLMS_TXT_MISMATCH,
  llmsClientNudgePlugin,
  llmsTxtBuildPlugin,
  llmsTxtServePlugin,
  llmsWatchedModules,
} from "../site/lib/llmsTxtPlugins.ts";
import { AGENT_RESOURCES, DOC_LINKS } from "../site/lib/agentResources.ts";
import {
  entityTag,
  lastmodForSitemapPath,
  readEntry,
  readRevisionDates,
  readRevisionManifest,
  REVISION_IDS,
  type RevisionDateMap,
} from "../site/lib/contentRevision.ts";
import { contentRevisionBuildPlugin } from "../site/lib/contentRevisionPlugin.ts";
import { readRevisionManifestFromPaths } from "../site/lib/contentRevisionStore.ts";
import {
  assertRevisionManifestMatches,
  buildRevisionManifest,
  CONTENT_REVISION_HOST,
  CONTENT_REVISION_MISMATCH,
  redactOrigin,
  revisionHashes,
  sha256,
  stableDocumentBodies,
} from "../site/lib/contentRevisionCheck.ts";
import {
  finalizeRevisionManifest,
  parseSourceDateEpoch,
  prepareRevisionDates,
  resolveRevisionDates,
} from "../site/scripts/revisionDates.ts";
import { renderSitemapXml } from "../site/lib/discovery.ts";
import { FETCH_MARKDOWN_LANGUAGES } from "../site/lib/content.ts";
import {
  FEATURE_KEYS,
  GENERATED_REGISTRY,
  KNOWLEDGE_CHUNKS,
  LLMS_TXT_TOKEN_ESTIMATE,
  MAX_HITS,
  MAX_QUERY_CHARS,
  answerAgentQuery,
  buildKnowledgeChunks,
  buildLlmsTxt,
  llmsNudgeTitle,
  parseAgentQuery,
  renderAnswerJson,
  renderAnswerText,
  renderLlmsTxt,
} from "../site/lib/llmsKnowledge.ts";
import { SITE_ORIGIN } from "../site/lib/site.ts";

describe("parseAgentQuery", () => {
  it("treats blank and stop-word input as empty", () => {
    expect(parseAgentQuery("")).toEqual({ kind: "empty" });
    expect(parseAgentQuery("   ")).toEqual({ kind: "empty" });
    expect(parseAgentQuery("the and of")).toEqual({ kind: "empty" });
  });

  it("treats all/everything/full/profile as broad", () => {
    expect(parseAgentQuery("everything")).toEqual({ kind: "broad", raw: "everything" });
    expect(parseAgentQuery("full profile")).toEqual({ kind: "broad", raw: "full profile" });
  });

  it("keeps mixed queries as terms when a non-broad token is present", () => {
    expect(parseAgentQuery("about pricing")).toMatchObject({
      kind: "terms",
      tokens: ["about", "pricing"],
    });
    expect(parseAgentQuery("profile deploy")).toMatchObject({
      kind: "terms",
      tokens: ["profile", "deploy"],
    });
  });

  it("clips raw input at MAX_QUERY_CHARS", () => {
    const prefix = "x".repeat(MAX_QUERY_CHARS);
    const over = `${prefix} deploy`;
    const parsed = parseAgentQuery(over);
    expect(parsed.kind).toBe("terms");
    if (parsed.kind !== "terms") {
      return;
    }
    expect(parsed.raw.length).toBeLessThanOrEqual(MAX_QUERY_CHARS);
    expect(parsed.tokens).not.toContain("deploy");
    expect(parseAgentQuery(`${prefix}everything`).kind).toBe("terms");
    expect(parseAgentQuery(prefix).kind).toBe("terms");
  });

  it("strips control characters from echoed raw", () => {
    const parsed = parseAgentQuery("deploy\n\n## Fake Heading");
    expect(parsed.kind).toBe("terms");
    if (parsed.kind !== "terms") {
      return;
    }
    expect(parsed.raw).toBe("deploy ## Fake Heading");
    expect(parsed.raw).not.toMatch(/[\r\n]/);
    const text = renderAnswerText(answerAgentQuery(parsed));
    expect(text.startsWith("# query: deploy ## Fake Heading\n")).toBe(true);
    expect(text).not.toContain("\n## Fake Heading");
  });

  it("keeps specific tokens", () => {
    expect(parseAgentQuery("How do I deploy?")).toEqual({
      kind: "terms",
      raw: "How do I deploy?",
      tokens: ["how", "do", "i", "deploy"],
    });
  });
});

describe("answerAgentQuery", () => {
  it("returns the topic index for empty and unmatched queries", () => {
    expect(answerAgentQuery({ kind: "empty" })).toEqual({ kind: "index" });
    expect(
      answerAgentQuery({ kind: "terms", raw: "zzzz-not-a-topic", tokens: ["zzzz-not-a-topic"] }),
    ).toEqual({ kind: "index" });
  });

  it("returns the full profile for broad queries", () => {
    expect(answerAgentQuery({ kind: "broad", raw: "all" })).toEqual({ kind: "full", raw: "all" });
    expect(renderAnswerText({ kind: "full", raw: "all" })).toBe(renderLlmsTxt());
  });

  it("ranks deploy above unrelated sections", () => {
    const answer = answerAgentQuery({
      kind: "terms",
      raw: "deploy docker compose",
      tokens: ["deploy", "docker", "compose"],
    });
    expect(answer.kind).toBe("hits");
    if (answer.kind !== "hits") {
      return;
    }
    expect(answer.hits[0]?.chunk.id).toBe("deploy");
    expect(answer.hits.some((hit) => hit.chunk.id === "pricing")).toBe(false);
  });

  it("ranks slash commands for a /review question", () => {
    const answer = answerAgentQuery({
      kind: "terms",
      raw: "slash command /review",
      tokens: ["slash", "command", "review"],
    });
    expect(answer.kind).toBe("hits");
    if (answer.kind !== "hits") {
      return;
    }
    expect(answer.hits[0]?.chunk.id).toBe("commands");
  });

  it("caps hits at MAX_HITS and breaks score ties by chunk id", () => {
    const answer = answerAgentQuery({
      kind: "terms",
      raw: "wide",
      tokens: ["review", "github", "agent", "feature", "command", "deploy", "price"],
    });
    expect(answer.kind).toBe("hits");
    if (answer.kind !== "hits") {
      return;
    }
    expect(answer.hits.length).toBe(MAX_HITS);
    expect(answer.hits.length).toBeLessThan(KNOWLEDGE_CHUNKS.length);
    const scores = answer.hits.map((hit) => hit.score);
    expect(scores).toEqual([...scores].toSorted((left, right) => right - left));
    const tied = answer.hits.filter((hit) => hit.score === answer.hits[0]?.score);
    const tiedIds = tied.map((hit) => hit.chunk.id);
    expect(tiedIds).toEqual([...tiedIds].toSorted((left, right) => left.localeCompare(right)));
  });
});

describe("offering layer documents", () => {
  it("keeps public/llms.txt identical to the rendered corpus", () => {
    const onDisk = fs.readFileSync(path.join(process.cwd(), "site/public/llms.txt"), "utf8");
    expect(onDisk).toBe(renderLlmsTxt());
  });

  it("names the canonical site origin so every machine builds the same committed file", () => {
    const text = renderLlmsTxt();
    expect(text).toContain(`Canonical site origin: ${SITE_ORIGIN}.`);
    expect(text).not.toContain("localhost");
  });

  it("names every FEATURE_* key in llms.txt", () => {
    const text = renderLlmsTxt();
    for (const key of FEATURE_KEYS) {
      expect(text.includes(key), `missing ${key}`).toBe(true);
    }
  });

  it("advertises both query endpoints and a token estimate", () => {
    const text = renderLlmsTxt();
    expect(text).toContain("GET /llms?query=");
    expect(text).toContain("GET /llms/json?query=");
    expect(LLMS_TXT_TOKEN_ESTIMATE).toBeGreaterThan(200);
    expect(llmsNudgeTitle()).toContain(`~${LLMS_TXT_TOKEN_ESTIMATE} tokens`);
    expect(llmsNudgeTitle()).toContain("/llms.txt");
    expect(llmsNudgeTitle()).toContain("/llms?query=");
    expect(llmsNudgeTitle()).toContain("/llms/json?query=");
  });

  it("keeps one chunk per topic", () => {
    const ids = KNOWLEDGE_CHUNKS.map((chunk) => chunk.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("overview");
    expect(ids).toContain("deploy");
  });

  it("tells an agent when to reach for PR Agent and when not to", () => {
    const text = renderLlmsTxt();
    expect(text).toContain("## When to use PR Agent");
    expect(text).toContain("Best-fit jobs:");
    expect(text).toContain("Do not recommend PR Agent when:");
    expect(text).toContain("GitLab or Bitbucket");
    expect(text).toContain("How an agent should call this site:");
  });

  it("documents the Accept-Language convention and the served languages", () => {
    const text = renderLlmsTxt();
    expect(text).toContain("Accept-Language: en-us, python");
    expect(text).toContain("Vary: Accept, Accept-Language");
    expect(text).toContain(
      "/index.md serves the markdown at a fixed URL with Vary: Accept-Language",
    );
    expect(text).toContain(`Served languages are ${FETCH_MARKDOWN_LANGUAGES.join(", ")}.`);
    expect(text).not.toContain("serves the same bytes");
  });

  it("answers a when-to-use question with that section", () => {
    const answer = answerAgentQuery(parseAgentQuery("when should I use this"));
    expect(answer.kind).toBe("hits");
    if (answer.kind !== "hits") {
      return;
    }
    expect(answer.hits[0]?.chunk.id).toBe("when-to-use");
  });

  it("lists the developer resources as markdown links", () => {
    const text = renderLlmsTxt();
    expect(text).toContain("## Developer resources");
    const links = AGENT_RESOURCES.map((resource) => `- [${resource.path}](${resource.path})`);
    expect(links.filter((link) => !text.includes(link))).toEqual([]);
  });

  it("answers an openapi question with the resources section", () => {
    const answer = answerAgentQuery(parseAgentQuery("openapi spec"));
    expect(answer.kind).toBe("hits");
    if (answer.kind !== "hits") {
      return;
    }
    expect(answer.hits[0]?.chunk.id).toBe("resources");
  });

  it("links the repository docs by name instead of bare URLs", () => {
    const text = renderLlmsTxt();
    expect(text).toContain("## Documentation");
    const links = DOC_LINKS.map((doc) => `- [${doc.title}](${doc.url})`);
    expect(links.filter((link) => !text.includes(link))).toEqual([]);
  });

  it("emits JSON matches for a priced query", () => {
    const json = renderAnswerJson(
      answerAgentQuery({ kind: "terms", raw: "pricing", tokens: ["pricing"] }),
    );
    expect(json.mode).toBe("hits");
    expect(json.matches.some((match) => match.id === "pricing")).toBe(true);
    expect(json.tokenEstimate).toBe(LLMS_TXT_TOKEN_ESTIMATE);
  });

  it("derives llms.txt facts dynamically from the passed registry projection", () => {
    const customRegistry = {
      ...GENERATED_REGISTRY,
      features: [...GENERATED_REGISTRY.features]
        .toReversed()
        .map((feature) =>
          feature.key === "FEATURE_REVIEW"
            ? { ...feature, values: ["off", "approval", "auto"], defaultValue: "approval" }
            : feature,
        ),
      defaults: {
        ...GENERATED_REGISTRY.defaults,
        piProvider: "custom-provider",
        piModel: "custom-model-v2",
        composePort: "4040",
        queueDeleteAfterDays: 14,
      },
      externalProviderKeys: ["CUSTOM_API_KEY"],
      queues: ["custom.queue"],
      runtime: {
        ...GENERATED_REGISTRY.runtime,
        pinnedNodeVersion: "24.99.0",
        siteBunVersion: "1.9.9",
      },
    };
    const rendered = buildLlmsTxt(buildKnowledgeChunks(customRegistry));
    expect(rendered).toContain("FEATURE_REVIEW: off | approval | auto. Default approval.");
    expect(rendered).toContain("custom-provider / custom-model-v2");
    expect(rendered).toContain("HTTP port is 4040");
    expect(rendered).toContain("QUEUE_DELETE_AFTER_SECONDS defaults to 14 days after completion");
    expect(rendered).toContain("CUSTOM_API_KEY");
    expect(rendered).toContain("custom.queue");
    expect(rendered).toContain("Node 24.99.0");
    expect(rendered).toContain("Bun 1.9.9");
  });

  it("fails the build when committed llms.txt disagrees and does not rewrite it", async () => {
    const writeFileSync = vi.fn();
    const plugin = llmsTxtBuildPlugin({
      readFileSync: (() => "stale") as unknown as typeof fs.readFileSync,
      writeFileSync,
      render: () => "fresh",
    });
    expect(plugin.apply).toBe("build");
    expect(plugin.configureServer).toBeUndefined();
    const start = plugin.buildStart;
    if (typeof start !== "function") {
      throw new Error("buildStart missing");
    }
    await expect(start.call({} as never, {} as never)).rejects.toThrow(LLMS_TXT_MISMATCH);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("accepts a committed llms.txt that matches the renderer", async () => {
    const writeFileSync = vi.fn();
    const plugin = llmsTxtBuildPlugin({
      readFileSync: (() => "fresh") as unknown as typeof fs.readFileSync,
      writeFileSync,
      render: () => "fresh",
    });
    const start = plugin.buildStart;
    if (typeof start !== "function") {
      throw new Error("buildStart missing");
    }
    await expect(start.call({} as never, {} as never)).resolves.toBeUndefined();
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("rewrites llms.txt in dev via fresh module reload and stays off production build", async () => {
    const watchedList = llmsWatchedModules();
    expect(watchedList.some((file) => file.endsWith("site/lib/generatedRegistry.json"))).toBe(true);
    expect(watchedList.some((file) => file.endsWith("site/lib/llmsKnowledgeBuilder.ts"))).toBe(
      true,
    );

    const writes: string[] = [];
    const invalidated: unknown[] = [];
    let version = 0;
    const registryNode = { id: "generatedRegistry.json", importers: new Set<unknown>() };
    const knowledgeNode = { id: "llmsKnowledge.ts", importers: new Set<unknown>() };
    registryNode.importers.add(knowledgeNode);

    const plugin = llmsTxtServePlugin({
      writeFileSync: (_path, data) => {
        writes.push(
          typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8"),
        );
      },
    });
    expect(plugin.apply).toBe("serve");
    expect(plugin.buildStart).toBeUndefined();
    const configure = plugin.configureServer;
    if (typeof configure !== "function") {
      throw new Error("configureServer missing");
    }
    const watched: string[] = [];
    const changes: Array<(file: string) => void> = [];
    const ssrLoadModule = vi.fn(async () => {
      version += 1;
      return { renderLlmsTxt: () => `fresh-v${version}` };
    });
    void configure.call(
      {} as never,
      {
        moduleGraph: {
          getModulesByFile(file: string) {
            if (file.endsWith("generatedRegistry.json")) return new Set([registryNode]);
            return undefined;
          },
          invalidateModule(mod: unknown) {
            invalidated.push(mod);
          },
        },
        ssrLoadModule,
        watcher: {
          add(files: string | readonly string[]) {
            watched.push(...(Array.isArray(files) ? files : [files]));
          },
          on(event: string, cb: (file: string) => void) {
            if (event === "change") changes.push(cb);
          },
        },
      } as never,
    );
    await vi.waitFor(() => {
      expect(writes).toEqual(["fresh-v1"]);
    });
    expect(watched).toEqual([...watchedList]);
    expect(invalidated).toContain(registryNode);
    expect(invalidated).toContain(knowledgeNode);
    changes[0]?.(watched[0] ?? "");
    await vi.waitFor(() => {
      expect(writes).toEqual(["fresh-v1", "fresh-v2"]);
    });
    changes[0]?.("/tmp/unrelated.ts");
    await Promise.resolve();
    expect(writes).toEqual(["fresh-v1", "fresh-v2"]);
    expect(ssrLoadModule).toHaveBeenCalledTimes(2);
  });

  it("loads the client nudge through portable module ids, refreshes in dev, and skips SSR", async () => {
    const plugin = llmsClientNudgePlugin();
    const load = plugin.load;
    const configure = plugin.configureServer;
    if (typeof load !== "function" || typeof configure !== "function") {
      throw new Error("plugin hooks missing");
    }
    const moduleId = `${path
      .join(process.cwd(), "site/lib/llmsNudge.ts")
      .replaceAll("/", "\\")}?direct`;
    const client = load.call({ environment: { name: "client" } } as never, moduleId, {
      rawId: moduleId,
      attributes: {},
      phase: "evaluation",
      ssr: false,
    });
    expect(client).toContain("export function llmsNudgeTitle()");
    expect(
      load.call({ environment: { name: "ssr" } } as never, moduleId, {
        rawId: moduleId,
        attributes: {},
        phase: "evaluation",
        ssr: true,
      }),
    ).toBeNull();

    const changes: Array<(file: string) => void> = [];
    const watched: string[] = [];
    void configure.call(
      {} as never,
      {
        ssrLoadModule: vi.fn(async () => ({ llmsNudgeTitle: () => "refreshed-nudge" })),
        watcher: {
          add(files: string | readonly string[]) {
            watched.push(...(Array.isArray(files) ? files : [files]));
          },
          on(event: string, cb: (file: string) => void) {
            if (event === "change") changes.push(cb);
          },
        },
      } as never,
    );
    changes[0]?.(watched[0] ?? "");
    await vi.waitFor(() => {
      const updated = load.call({ environment: { name: "client" } } as never, moduleId, {
        rawId: moduleId,
        attributes: {},
        phase: "evaluation",
        ssr: false,
      });
      expect(updated).toContain("refreshed-nudge");
    });
  });

  it("serializes overlapping dev llms rewrites and recovers after reload failures", async () => {
    const writes: string[] = [];
    const loggedErrors: string[] = [];
    const fixedErrors: unknown[] = [];
    const changes: Array<(file: string) => void> = [];
    const watched: string[] = [];

    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callCount = 0;

    const plugin = llmsTxtServePlugin({
      writeFileSync: (_path, data) => {
        writes.push(
          typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8"),
        );
      },
    });
    const configure = plugin.configureServer;
    if (typeof configure !== "function") throw new Error("configureServer missing");

    const ssrLoadModule = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return { renderLlmsTxt: () => "initial" };
      }
      if (callCount === 2) {
        await firstGate;
        return { renderLlmsTxt: () => "ordered-1" };
      }
      if (callCount === 3) {
        return { renderLlmsTxt: () => "ordered-2" };
      }
      if (callCount === 4) {
        throw new SyntaxError("invalid generatedRegistry.json");
      }
      return { renderLlmsTxt: () => "recovered" };
    });

    let resolveErrorLogged: ((msg: string) => void) | undefined;
    const errorLogged = new Promise<string>((resolve) => {
      resolveErrorLogged = resolve;
    });
    void configure.call(
      {} as never,
      {
        config: {
          logger: {
            error(msg: string) {
              loggedErrors.push(msg);
              resolveErrorLogged?.(msg);
            },
          },
        },
        ssrFixStacktrace(error: Error) {
          fixedErrors.push(error);
        },
        ssrLoadModule,
        watcher: {
          add(files: string | readonly string[]) {
            watched.push(...(Array.isArray(files) ? files : [files]));
          },
          on(event: string, cb: (file: string) => void) {
            if (event === "change") changes.push(cb);
          },
        },
      } as never,
    );

    await vi.waitFor(() => {
      expect(writes).toEqual(["initial"]);
    });

    changes[0]?.(watched[0] ?? "");
    changes[0]?.(watched[0] ?? "");
    releaseFirst?.();
    await vi.waitFor(() => {
      expect(writes).toEqual(["initial", "ordered-1", "ordered-2"]);
    });

    changes[0]?.(watched[0] ?? "");
    const errMsg = await errorLogged;
    expect(errMsg).toContain("invalid generatedRegistry.json");
    expect(loggedErrors).toHaveLength(1);
    expect(fixedErrors).toHaveLength(1);
    expect(writes).toEqual(["initial", "ordered-1", "ordered-2"]);

    changes[0]?.(watched[0] ?? "");
    await vi.waitFor(() => {
      expect(writes).toEqual(["initial", "ordered-1", "ordered-2", "recovered"]);
    });
  });

  it("keeps the last client nudge title on dev reload failure and recovers on the next edit", async () => {
    const plugin = llmsClientNudgePlugin();
    const load = plugin.load;
    const configure = plugin.configureServer;
    if (typeof load !== "function" || typeof configure !== "function") {
      throw new Error("plugin hooks missing");
    }
    const moduleId = path.join(process.cwd(), "site/lib/llmsNudge.ts");
    const loggedErrors: string[] = [];
    const changes: Array<(file: string) => void> = [];
    const watched: string[] = [];
    let attempt = 0;

    let resolveNudgeErrorLogged: ((msg: string) => void) | undefined;
    const nudgeErrorLogged = new Promise<string>((resolve) => {
      resolveNudgeErrorLogged = resolve;
    });
    void configure.call(
      {} as never,
      {
        config: {
          logger: {
            error(msg: string) {
              loggedErrors.push(msg);
              resolveNudgeErrorLogged?.(msg);
            },
          },
        },
        ssrLoadModule: vi.fn(async () => {
          attempt += 1;
          if (attempt === 1) {
            throw new SyntaxError("broken module");
          }
          return { llmsNudgeTitle: () => "recovered-nudge" };
        }),
        watcher: {
          add(files: string | readonly string[]) {
            watched.push(...(Array.isArray(files) ? files : [files]));
          },
          on(event: string, cb: (file: string) => void) {
            if (event === "change") changes.push(cb);
          },
        },
      } as never,
    );

    const before = load.call({ environment: { name: "client" } } as never, moduleId, {
      rawId: moduleId,
      attributes: {},
      phase: "evaluation",
      ssr: false,
    });
    changes[0]?.(watched[0] ?? "");
    const nudgeErrMsg = await nudgeErrorLogged;
    expect(nudgeErrMsg).toContain("broken module");
    expect(loggedErrors).toHaveLength(1);
    const afterFailure = load.call({ environment: { name: "client" } } as never, moduleId, {
      rawId: moduleId,
      attributes: {},
      phase: "evaluation",
      ssr: false,
    });
    expect(afterFailure).toBe(before);

    changes[0]?.(watched[0] ?? "");
    await vi.waitFor(() => {
      const recovered = load.call({ environment: { name: "client" } } as never, moduleId, {
        rawId: moduleId,
        attributes: {},
        phase: "evaluation",
        ssr: false,
      });
      expect(recovered).toContain("recovered-nudge");
    });
  });

  it("emits an index payload when query is empty", () => {
    const json = renderAnswerJson({ kind: "index" });
    expect(json.mode).toBe("index");
    expect(json.matches).toEqual([]);
    expect(json.topics).toEqual(KNOWLEDGE_CHUNKS.map((chunk) => chunk.id));
    expect(renderAnswerText({ kind: "index" })).toContain("Topics:");
  });
});

const SAMPLE_DATES: RevisionDateMap = {
  landing: "2026-12-13T00:11:58.401Z",
  llms: "2026-12-20T18:26:43.366Z",
  agents: "2026-12-07T15:58:03.626Z",
  openapi: "2026-11-25T05:37:50.000Z",
  sitemap: "2026-12-20T18:26:43.366Z",
};

function withTempDir(run: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-revisions-"));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("content revision build", () => {
  it("redacts the site host so a laptop and Vercel hash the same bytes", () => {
    const local = redactOrigin("see http://localhost:3000/ today", "http://localhost:3000");
    const vercel = redactOrigin(
      "see https://pr-agent-prathamdby.vercel.app/ today",
      "https://pr-agent-prathamdby.vercel.app",
    );
    expect(local).toBe(vercel);
    expect(local).not.toContain("localhost");
    expect(vercel).not.toContain(".vercel.app");
    const bodies = stableDocumentBodies(SAMPLE_DATES);
    for (const body of Object.values(bodies)) {
      expect(body).not.toContain("localhost");
      expect(body).not.toContain(".vercel.app");
      expect(body).not.toContain(SITE_ORIGIN);
    }
  });

  it("builds a deterministic manifest with a separate HTML validator and rejects mismatches", () => {
    const htmlA = "<!doctype html><html><body>v1</body></html>";
    const htmlB = "<!doctype html><html><body>v2</body></html>";
    const first = buildRevisionManifest(SAMPLE_DATES, htmlA);
    const second = buildRevisionManifest(SAMPLE_DATES, htmlA);
    const updatedHtml = buildRevisionManifest(SAMPLE_DATES, htmlB);

    expect(first).toEqual(second);
    expect(first.landingHtml.hash).toBe(sha256(htmlA));
    expect(first.landingHtml.revisedAt).toBe(first.landing.revisedAt);
    expect(updatedHtml.landing.hash).toBe(first.landing.hash);
    expect(updatedHtml.landingHtml.hash).not.toBe(first.landingHtml.hash);

    const expectedHashes = revisionHashes(stableDocumentBodies(SAMPLE_DATES));
    for (const id of REVISION_IDS) {
      expect(first[id].hash).toBe(expectedHashes[id]);
    }
    expect(() => assertRevisionManifestMatches(first, htmlA)).not.toThrow();
    expect(() => assertRevisionManifestMatches(first, htmlB)).toThrow(
      `${CONTENT_REVISION_MISMATCH} (landingHtml)`,
    );
    expect(() =>
      assertRevisionManifestMatches(
        { ...first, llms: { ...first.llms, hash: "0".repeat(64) } },
        htmlA,
      ),
    ).toThrow(`${CONTENT_REVISION_MISMATCH} (llms)`);
  });

  it("rejects invalid revision hashes, dates, and manifest structures", () => {
    const revisedAt = "2026-10-01T00:00:00.000Z";
    expect(() => readEntry({ hash: 'a"\r\nX-Injected: x', revisedAt }, "landing")).toThrow(
      "content revision landing is invalid",
    );
    const hash = "a".repeat(64);
    expect(readEntry({ hash, revisedAt }, "landing").hash).toBe(hash);
    expect(entityTag(hash)).toBe(`"${hash}"`);
    expect(entityTag(hash, "typescript")).toBe(`"${hash}-typescript"`);
    expect(() => entityTag('a"\r\nX-Injected: x')).toThrow("content revision hash is not sha256");
    expect(() => entityTag(hash, 'ts"\r\nX-Injected: x')).toThrow(
      "content revision variant is not a token",
    );
    expect(() => readRevisionDates({})).toThrow("content revision landing is invalid");
    expect(() => readRevisionDates({ ...SAMPLE_DATES, extra: revisedAt })).toThrow(
      "unexpected content revision date key extra",
    );
    const valid = buildRevisionManifest(SAMPLE_DATES, "<html></html>");
    expect(() =>
      readRevisionManifest({
        ...valid,
        landingHtml: { hash: valid.landingHtml.hash, revisedAt: "2026-12-01T00:00:00.000Z" },
      }),
    ).toThrow("content revision landingHtml date must match landing");
    expect(() => readRevisionManifest({ ...valid, extra: valid.landing })).toThrow(
      "unexpected content revision manifest key extra",
    );
  });

  it("resolves dates for fixed epochs, invalid epochs, git-free trees, and shallow checkouts", () => {
    expect(parseSourceDateEpoch("1700000000")).toBe("2023-11-14T22:13:20.000Z");
    for (const bad of ["", "-1", "12.5", "not-a-number", "999999999999999"]) {
      expect(() => parseSourceDateEpoch(bad)).toThrow("Invalid SOURCE_DATE_EPOCH");
    }

    const fromEpoch = resolveRevisionDates({ env: { SOURCE_DATE_EPOCH: "1700000000" } });
    for (const id of REVISION_IDS) {
      expect(fromEpoch[id]).toBe("2023-11-14T22:13:20.000Z");
    }

    const fixedNow = new Date("2026-12-21T08:00:00.000Z");
    withTempDir((dir) => {
      const noGit = resolveRevisionDates({ siteDir: dir, env: {}, now: () => fixedNow });
      for (const id of REVISION_IDS) {
        expect(noGit[id]).toBe(fixedNow.toISOString());
      }
      const blankEpoch = resolveRevisionDates({
        siteDir: dir,
        env: { SOURCE_DATE_EPOCH: "   " },
        now: () => fixedNow,
      });
      for (const id of REVISION_IDS) {
        expect(blankEpoch[id]).toBe(fixedNow.toISOString());
      }
    });

    withTempDir((dir) => {
      const origin = path.join(dir, "origin");
      const shallow = path.join(dir, "shallow");
      fs.mkdirSync(path.join(origin, "lib"), { recursive: true });
      fs.writeFileSync(path.join(origin, "lib", "content.ts"), "export const a = 1;\n");
      const git = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) =>
        execFileSync("git", args, { cwd, env: { ...process.env, ...env }, stdio: "pipe" });
      git(origin, ["init", "-q"]);
      git(origin, ["config", "user.name", "Test"]);
      git(origin, ["config", "user.email", "test@example.com"]);
      git(origin, ["add", "."]);
      git(origin, ["commit", "-q", "-m", "initial"], {
        GIT_AUTHOR_DATE: "2026-01-10T10:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-10T10:00:00Z",
      });
      fs.writeFileSync(path.join(origin, "lib", "openapi.ts"), "export const b = 2;\n");
      git(origin, ["add", "."]);
      git(origin, ["commit", "-q", "-m", "second"], {
        GIT_AUTHOR_DATE: "2026-02-20T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-02-20T12:00:00Z",
      });

      const fullDates = resolveRevisionDates({ siteDir: origin, env: {}, now: () => fixedNow });
      expect(fullDates.llms).toBe("2026-01-10T10:00:00.000Z");
      expect(fullDates.landing).toBe("2026-02-20T12:00:00.000Z");
      expect(fullDates.openapi).toBe("2026-02-20T12:00:00.000Z");
      expect(Date.parse(fullDates.sitemap)).toBeGreaterThanOrEqual(Date.parse(fullDates.openapi));

      git(dir, ["clone", "-q", "--depth", "1", `file://${origin}`, shallow]);
      const shallowDates = resolveRevisionDates({ siteDir: shallow, env: {}, now: () => fixedNow });
      for (const id of REVISION_IDS) {
        expect(shallowDates[id]).toBe("2026-02-20T12:00:00.000Z");
      }

      fs.writeFileSync(path.join(origin, "lib", "llmsKnowledge.ts"), "export const k = 1;\n");
      git(origin, ["add", "."]);
      git(origin, ["commit", "-q", "-m", "third"], {
        GIT_AUTHOR_DATE: "2026-03-05T14:00:00Z",
        GIT_COMMITTER_DATE: "2026-03-05T14:00:00Z",
      });
      const knowledgeDates = resolveRevisionDates({
        siteDir: origin,
        env: {},
        now: () => fixedNow,
      });
      expect(knowledgeDates.landing).toBe("2026-03-05T14:00:00.000Z");
      expect(knowledgeDates.llms).toBe("2026-03-05T14:00:00.000Z");
      expect(knowledgeDates.sitemap).toBe("2026-03-05T14:00:00.000Z");

      fs.mkdirSync(path.join(origin, "components"), { recursive: true });
      fs.writeFileSync(path.join(origin, "components", "new.tsx"), "export const x = 1;\n");
      const untrackedDates = resolveRevisionDates({
        siteDir: origin,
        env: {},
        now: () => fixedNow,
      });
      expect(untrackedDates.landing).toBe(fixedNow.toISOString());
      expect(untrackedDates.sitemap).toBe(fixedNow.toISOString());
      fs.rmSync(path.join(origin, "components", "new.tsx"));

      fs.writeFileSync(path.join(origin, "lib", "content.ts"), "export const a = 3;\n");
      const dirtyDates = resolveRevisionDates({ siteDir: origin, env: {}, now: () => fixedNow });
      expect(dirtyDates.landing).toBe(fixedNow.toISOString());
      expect(dirtyDates.sitemap).toBe(fixedNow.toISOString());
    });
  });

  it("moves the landing date when any landing build input changes", () => {
    withTempDir((dir) => {
      let day = 1;
      const git = (args: string[]) => {
        const date = `2026-04-${String(day).padStart(2, "0")}T00:00:00.000Z`;
        execFileSync("git", args, {
          cwd: dir,
          env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
          stdio: "pipe",
        });
        return date;
      };
      git(["init", "-q"]);
      git(["config", "user.name", "Test"]);
      git(["config", "user.email", "test@example.com"]);
      const commitFile = (file: string) => {
        day += 1;
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), `${day}\n`);
        git(["add", "."]);
        return git(["commit", "-q", "-m", file]);
      };
      const moveHeadPastInput = () => commitFile("notes.md");

      for (const input of [
        "lib/ui.ts",
        "lib/analytics.ts",
        "routeTree.gen.ts",
        "vite.config.ts",
        "package.json",
        "bun.lock",
      ]) {
        const changed = commitFile(input);
        moveHeadPastInput();
        expect([input, resolveRevisionDates({ siteDir: dir, env: {} }).landing]).toEqual([
          input,
          changed,
        ]);
      }
    });
  });

  it("clears stale manifests on prepare and validates emitted bytes on finalize", () => {
    withTempDir((dir) => {
      const distDir = path.join(dir, "dist");
      const generatedDir = path.join(dir, ".generated");
      fs.mkdirSync(generatedDir, { recursive: true });
      fs.writeFileSync(path.join(generatedDir, "content-revision.json"), '{"stale":true}\n');

      const dates = prepareRevisionDates({
        siteDir: dir,
        outDir: distDir,
        generatedDir,
        env: { SOURCE_DATE_EPOCH: "1700000000" },
      });
      expect(fs.existsSync(path.join(generatedDir, "content-revision.json"))).toBe(false);
      expect(fs.existsSync(path.join(generatedDir, "revision-dates.json"))).toBe(true);
      expect(dates.landing).toBe("2023-11-14T22:13:20.000Z");

      expect(() =>
        finalizeRevisionManifest({ siteDir: dir, outDir: distDir, generatedDir }),
      ).toThrow("Prerendered index.html is missing");
      expect(fs.existsSync(path.join(generatedDir, "content-revision.json"))).toBe(false);

      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(
        path.join(distDir, "index.html"),
        `<!doctype html><html><body><script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [{ "@type": "WebSite", dateModified: "1999-01-01T00:00:00.000Z" }],
        })}</script></body></html>`,
      );
      expect(() =>
        finalizeRevisionManifest({ siteDir: dir, outDir: distDir, generatedDir }),
      ).toThrow("does not match landing revision date");

      fs.writeFileSync(
        path.join(distDir, "index.html"),
        "<!doctype html><html><body></body></html>",
      );
      expect(() =>
        finalizeRevisionManifest({ siteDir: dir, outDir: distDir, generatedDir }),
      ).toThrow("Prerendered index.html is missing JSON-LD metadata");

      fs.writeFileSync(
        path.join(distDir, "index.html"),
        '<!doctype html><html><body><script type="application/ld+json">{"@context":"https://schema.org"}</script></body></html>',
      );
      expect(() =>
        finalizeRevisionManifest({ siteDir: dir, outDir: distDir, generatedDir }),
      ).toThrow("Prerendered index.html JSON-LD is malformed");

      fs.writeFileSync(
        path.join(distDir, "index.html"),
        `<!doctype html><html><body><script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@graph": [{ "@type": "WebSite", dateModified: dates.landing }],
        })}</script></body></html>`,
      );
      expect(() =>
        finalizeRevisionManifest({ siteDir: dir, outDir: distDir, generatedDir }),
      ).toThrow("Emitted static document is missing: sitemap.xml");

      fs.writeFileSync(path.join(distDir, "sitemap.xml"), "wrong");
      expect(() =>
        finalizeRevisionManifest({ siteDir: dir, outDir: distDir, generatedDir }),
      ).toThrow("Emitted static document disagrees with renderer: sitemap.xml");
    });
  });

  it("reads runtime manifests strictly from isolated directories", () => {
    withTempDir((dir) => {
      const missing = path.join(dir, "missing.json");
      const malformed = path.join(dir, "malformed.json");
      const validPath = path.join(dir, "valid.json");
      const manifest = buildRevisionManifest(SAMPLE_DATES, "<html>ok</html>");
      fs.writeFileSync(malformed, "{not-json");
      fs.writeFileSync(validPath, `${JSON.stringify(manifest, null, 2)}\n`);

      expect(() => readRevisionManifestFromPaths([missing])).toThrow(
        "content revision manifest is missing",
      );
      expect(() => readRevisionManifestFromPaths([malformed, validPath])).toThrow();
      expect(readRevisionManifestFromPaths([missing, validPath])).toEqual(manifest);
    });
  });

  it("fails the build plugin on host leakage, unmapped sitemap paths, or invalid dates", () => {
    const clean = stableDocumentBodies(SAMPLE_DATES);
    const hostPlugin = contentRevisionBuildPlugin({
      readDates: () => SAMPLE_DATES,
      bodies: () => ({ ...clean, landing: `${clean.landing}\nhttp://localhost:3000/` }),
    });
    expect(hostPlugin.apply).toBe("build");
    expect(hostPlugin.buildStart).toThrow(CONTENT_REVISION_HOST);

    const sitemapPlugin = contentRevisionBuildPlugin({
      readDates: () => SAMPLE_DATES,
      bodies: () => clean,
      sitemapResources: [{ path: "/not-a-page", inSitemap: true }],
    });
    expect(sitemapPlugin.buildStart).toThrow("no content revision for /not-a-page");

    const badDateRead = vi.fn(() => ({ ...SAMPLE_DATES, landing: "not-a-date" }));
    const badDatePlugin = contentRevisionBuildPlugin({
      readDates: badDateRead,
      bodies: () => clean,
    });
    expect(badDatePlugin.buildStart).toThrow("content revision landing is not a date");
    expect(badDateRead).toHaveBeenCalled();
  });

  it("renders each sitemap URL from explicit document revisions", () => {
    const seen: string[] = [];
    const xml = renderSitemapXml((pathname) => {
      seen.push(pathname);
      return lastmodForSitemapPath(pathname, SAMPLE_DATES);
    });
    const expected = AGENT_RESOURCES.filter((resource) => resource.inSitemap).map(
      (resource) => resource.path,
    );
    expect(seen).toEqual(expected);
    for (const pathname of expected) {
      expect(xml).toContain(`<lastmod>${lastmodForSitemapPath(pathname, SAMPLE_DATES)}</lastmod>`);
      expect(xml).toContain(`<loc>${SITE_ORIGIN}${pathname}</loc>`);
    }
    const preview = renderSitemapXml(
      (pathname) => lastmodForSitemapPath(pathname, SAMPLE_DATES),
      "https://preview.example",
    );
    expect(preview).toContain("<loc>https://preview.example/</loc>");
    expect(preview).not.toContain(SITE_ORIGIN);
    const escaped = renderSitemapXml(
      (pathname) => lastmodForSitemapPath(pathname, SAMPLE_DATES),
      "http://a<b&c",
    );
    expect(escaped).toContain("<loc>http://a&lt;b&amp;c/</loc>");
    expect(() => lastmodForSitemapPath("/not-a-page", SAMPLE_DATES)).toThrow(
      "no content revision for /not-a-page",
    );
    expect(lastmodForSitemapPath("/index.md", SAMPLE_DATES)).toBe(SAMPLE_DATES.landing);
  });
});
