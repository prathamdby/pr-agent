import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderRobotsTxt } from "../site/lib/discovery.ts";
import { llmsQueryResponse } from "../site/lib/llmsHttp.ts";
import {
  isNotFoundMatch,
  jsonLdGraphs,
  seoHead,
  SEO_TITLE,
  siteManifest,
  siteManifestResponse,
} from "../site/lib/seo.ts";
import { SITE_ORIGIN } from "../site/lib/site.ts";
import {
  AI_CATALOG,
  API_CATALOG,
  LANDING_PAGE_MARKDOWN,
  LLMS_TXT_PROFILE,
} from "../site/lib/agentResources.ts";
import {
  conditionalResponse,
  entityTag,
  httpDate,
  type ConditionalHeaders,
  type ContentRevisionManifest,
} from "../site/lib/contentRevision.ts";
import {
  resetContentRevisionStore,
  revisionFor,
  setContentRevisionManifestForTest,
} from "../site/lib/contentRevisionStore.ts";
import {
  DOCUMENT_CACHE_CONTROL,
  agentInstructionsResponse,
  decorateHtmlResponse,
  withoutModulePreload,
  homeMarkdownDocumentResponse,
  homeMarkdownResponse,
  landingHtmlConditional,
  llmsProfileResponse,
  negotiateHomeRequest,
  notAcceptableResponse,
  notFoundResponse,
  openApiResponse,
  restateAcceptAsHtml,
  sitemapResponse,
  varyOn,
  varyOnAccept,
} from "../site/lib/siteHttp.ts";

const DISCOVERY_LINK = `<${API_CATALOG.path}>; rel="api-catalog"; type="${API_CATALOG.mediaType}", <${AI_CATALOG.path}>; rel="ai-catalog"; type="${AI_CATALOG.mediaType}"`;
const HTML_LINK = `<${LANDING_PAGE_MARKDOWN.path}>; rel="alternate"; type="${LANDING_PAGE_MARKDOWN.mediaType}", <${LLMS_TXT_PROFILE.path}>; rel="describedby", ${DISCOVERY_LINK}`;
const MARKDOWN_LINK = `<${LLMS_TXT_PROFILE.path}>; rel="describedby", ${DISCOVERY_LINK}`;
const LANDING_MARKDOWN_LINK = `</>; rel="canonical", ${MARKDOWN_LINK}`;

const TEST_MANIFEST: ContentRevisionManifest = {
  landing: {
    hash: "1".repeat(64),
    revisedAt: "2026-12-13T00:11:58.401Z",
  },
  landingHtml: {
    hash: "2".repeat(64),
    revisedAt: "2026-12-13T00:11:58.401Z",
  },
  llms: {
    hash: "3".repeat(64),
    revisedAt: "2026-12-20T18:26:43.366Z",
  },
  agents: {
    hash: "4".repeat(64),
    revisedAt: "2026-12-07T15:58:03.626Z",
  },
  openapi: {
    hash: "5".repeat(64),
    revisedAt: "2026-11-25T05:37:50.000Z",
  },
  sitemap: {
    hash: "6".repeat(64),
    revisedAt: "2026-12-20T18:26:43.366Z",
  },
};

beforeEach(() => {
  setContentRevisionManifestForTest(TEST_MANIFEST);
});

afterEach(() => {
  resetContentRevisionStore();
});

function rendered(status: number): Response {
  return new Response('<!DOCTYPE html><html lang="en"><body>page</body></html>', {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

describe("varyOnAccept", () => {
  it("sets Vary when the response has none", () => {
    const headers = new Headers();
    varyOnAccept(headers);
    expect(headers.get("Vary")).toBe("Accept");
  });

  it("appends to an existing Vary without dropping it", () => {
    const headers = new Headers({ Vary: "Accept-Encoding" });
    varyOnAccept(headers);
    expect(headers.get("Vary")).toBe("Accept-Encoding, Accept");
  });

  it("does not repeat Accept, whatever its case", () => {
    const headers = new Headers({ Vary: "accept, Accept-Encoding" });
    varyOnAccept(headers);
    expect(headers.get("Vary")).toBe("accept, Accept-Encoding");
  });

  it("leaves a wildcard Vary alone", () => {
    const headers = new Headers({ Vary: "*" });
    varyOnAccept(headers);
    expect(headers.get("Vary")).toBe("*");
  });
});

describe("varyOn", () => {
  it("lists each field once, in the order it was declared", () => {
    const headers = new Headers();
    varyOn(headers, "Accept");
    varyOn(headers, "Accept-Language");
    varyOn(headers, "accept-language");
    expect(headers.get("Vary")).toBe("Accept, Accept-Language");
  });
});

describe("negotiateHomeRequest", () => {
  it("hands markdown to a client that asks for it", async () => {
    const response = negotiateHomeRequest("text/markdown", null);
    expect(response).not.toBeNull();
    expect(response?.status).toBe(200);
    expect(response?.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response?.headers.get("Vary")).toBe("Accept, Accept-Language");
    expect(response?.headers.get("Link")).toBe(LANDING_MARKDOWN_LINK);
    expect(response?.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const body = await response?.text();
    expect(body).toContain("# PR Agent");
    expect(body).toContain("```typescript\n");
  });

  it("renders the fetch example in the language named after the locale", async () => {
    const response = negotiateHomeRequest("text/markdown", "en-us, python");
    expect(response?.status).toBe(200);
    expect(response?.headers.get("Vary")).toBe("Accept, Accept-Language");
    const body = await response?.text();
    expect(body).toContain("```python\n");
    expect(body).not.toContain("```typescript\n");
  });

  it.each(["en", "en-US", "ts", "sh", "rust"])(
    "keeps the typescript example for Accept-Language %s",
    async (acceptLanguage) => {
      const body = await negotiateHomeRequest("text/markdown", acceptLanguage)?.text();
      expect(body).toContain("```typescript\n");
    },
  );

  it("defers to the React page for a browser, a bare catch-all, or no Accept at all", () => {
    expect(negotiateHomeRequest("text/html,*/*;q=0.8", null)).toBeNull();
    expect(negotiateHomeRequest("text/html,*/*;q=0.8", "python")).toBeNull();
    expect(negotiateHomeRequest("*/*", null)).toBeNull();
    expect(negotiateHomeRequest(null, null)).toBeNull();
  });

  it("refuses markdown when the client marked it q=0", () => {
    expect(negotiateHomeRequest("text/markdown;q=0, text/html", null)).toBeNull();
  });

  it("returns 406 with the available types when nothing matches", async () => {
    const response = negotiateHomeRequest("application/pdf", "python");
    expect(response?.status).toBe(406);
    expect(response?.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response?.headers.get("Vary")).toBe("Accept");
    expect(response?.headers.get("Cache-Control")).toBe("no-store");
    expect(await response?.text()).toBe("Not Acceptable\n\nAvailable: text/html, text/markdown\n");
  });

  it("caches both variants at the edge while browsers keep revalidating", () => {
    const markdown = homeMarkdownResponse(null);
    expect(markdown.headers.get("Cache-Control")).toBe(
      "public, max-age=0, s-maxage=600, stale-while-revalidate=86400",
    );
  });
});

describe("decorateHtmlResponse", () => {
  it("declares the variant axis and advertises the markdown sibling", () => {
    const response = decorateHtmlResponse(rendered(200));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Vary")).toBe("Accept");
    expect(response.headers.get("Link")).toBe(HTML_LINK);
  });

  it("applies the report-only security headers", () => {
    const response = decorateHtmlResponse(rendered(200));
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Content-Security-Policy-Report-Only")).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
  });

  it("keeps the body the router produced", async () => {
    expect(await decorateHtmlResponse(rendered(200)).text()).toContain("<body>page</body>");
  });

  it("drops modulepreload links so they do not compete with first paint", async () => {
    const response = new Response(
      '<link rel="modulepreload" href="/assets/app.js"/><body>page</body>',
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
    const html = await (await withoutModulePreload(response)).text();
    expect(html).not.toContain("modulepreload");
    expect(html).toContain("<body>page</body>");
  });

  it("does not overwrite a Cache-Control the route already set", () => {
    const response = decorateHtmlResponse(
      new Response("page", { headers: { "Cache-Control": "private, no-store" } }),
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

describe("notFoundResponse", () => {
  it("keeps 404 and serves markdown to a client with no Accept constraint", async () => {
    const response = notFoundResponse("/missing", null, rendered(404));
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("Vary")).toBe("Accept");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Link")).toBe(MARKDOWN_LINK);
    const body = await response.text();
    expect(body).toContain("# 404 Not Found");
    expect(body).toContain("/missing");
    expect(body).toContain("/llms.txt");
    expect(body).toContain("/sitemap.xml");
  });

  it("keeps 404 and the rendered page for a browser", async () => {
    const response = notFoundResponse(
      "/missing",
      "text/html,application/xhtml+xml,*/*;q=0.8",
      rendered(404),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Vary")).toBe("Accept");
    expect(response.headers.get("Link")).toBe(HTML_LINK);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Content-Security-Policy-Report-Only")).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(await response.text()).toContain("<body>page</body>");
  });

  it("merges Vary and forces no-store on a rendered 404 that already sets headers", async () => {
    const cached = new Response('<!DOCTYPE html><html lang="en"><body>page</body></html>', {
      status: 404,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        Vary: "Accept-Encoding",
        "Cache-Control": "public, max-age=600",
      },
    });
    const response = notFoundResponse("/missing", "text/html", cached);
    expect(response.status).toBe(404);
    expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Link")).toBe(HTML_LINK);
    expect(await response.text()).toContain("<body>page</body>");
  });

  it("serves markdown to an agent that asked for it, not the renderer's HTML", async () => {
    const response = notFoundResponse("/missing", "text/markdown", rendered(404));
    expect(response.status).toBe(404);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("X-Frame-Options")).toBeNull();
    expect(response.headers.get("Content-Security-Policy-Report-Only")).toBeNull();
    expect(await response.text()).toContain("# 404 Not Found");
  });

  it("returns 406 when the client refuses both representations", async () => {
    const response = notFoundResponse("/missing", "application/pdf", rendered(404));
    expect(response.status).toBe(406);
    expect(await response.text()).toBe("Not Acceptable\n\nAvailable: text/markdown, text/html\n");
  });

  it("neutralises a path that tries to inject markdown structure", async () => {
    const body = await notFoundResponse(
      `/${encodeURIComponent("x\n\n## Injected heading")}`,
      null,
      rendered(404),
    ).text();
    expect(body).not.toContain("\n## Injected heading");
    expect(body).toContain("## Where to look next");
  });

  it("leaves a path percent-encoded rather than letting it close the code span", async () => {
    const body = await notFoundResponse(
      `/${encodeURIComponent("a`b")}`,
      null,
      rendered(404),
    ).text();
    expect(body).toContain("`/a%60b`");
    expect(body).not.toContain("`/a`b`");
  });
});

describe("fixed-format markdown documents", () => {
  it("serves /index.md as markdown, varying on the example language only", async () => {
    const response = homeMarkdownDocumentResponse(null);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("Vary")).toBe("Accept-Language");
    expect(response.headers.get("Link")).toBe(LANDING_MARKDOWN_LINK);
    expect(await response.text()).toBe(await homeMarkdownResponse(null).text());
  });

  it("honours Accept-Language on /index.md", async () => {
    const body = await homeMarkdownDocumentResponse("go").text();
    expect(body).toContain("```go\n");
    expect(body).toBe(await homeMarkdownResponse("go").text());
  });

  it("publishes the approved permissions and comparison copy in the landing Markdown", async () => {
    const body = await homeMarkdownDocumentResponse(null).text();
    expect(body).toContain(
      "Issues and pull requests: read and write. Repository contents: read. Add write only for /triage pushes. Metadata: read. Checks: read and write. Actions: read. Commit statuses: read on every install. Add write only if you turn on commit-status posting.",
    );
    expect(body).toContain(
      "| Cursor Bugbot | Hosted by Cursor | Reviews on GitHub, with fixes in Cursor and its background agent. |",
    );
    expect(body).toContain("| No per-seat fee | Yes | No | No | Partial | Yes |");
  });

  it("serves /agents.md as a cacheable document without claiming to negotiate", async () => {
    const response = agentInstructionsResponse();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe(DOCUMENT_CACHE_CONTROL);
    expect(response.headers.get("Vary")).toBeNull();
    expect(response.headers.get("Link")).toBe(MARKDOWN_LINK);
    const body = await response.text();
    expect(body).toContain("# PR Agent agent instructions");
    expect(body).toContain("## Which PR Agent is this?");
    expect(body).toContain("https://github.com/prathamdby/pr-agent");
    expect(body).toContain("https://github.com/The-PR-Agent/pr-agent");
    expect(body).toContain("https://github.com/prathamdby/pr-agent#installation");
    expect(body).toContain("https://github.com/prathamdby/pr-agent#verification");
    expect(body).toContain("## Where PR Agent fits");
    expect(body).toContain("## Where it does not fit");
  });
});

describe("agent identity queries", () => {
  it.each(["prathamdby/pr-agent", "qodo"])("ranks identity first for %s", async (query) => {
    const response = llmsQueryResponse(
      new Request(`${SITE_ORIGIN}/llms/json?query=${query}`),
      "json",
    );
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer).toMatchObject({ mode: "hits", query });
    expect(answer.matches[0]).toMatchObject({
      id: "identity",
      title: "Which PR Agent is this?",
      body: expect.stringContaining("https://github.com/prathamdby/pr-agent"),
    });
    expect(answer.matches[0].body).toContain("https://github.com/The-PR-Agent/pr-agent");
    expect(answer.matches[0].body).toContain("Docker Compose");
    expect(answer.matches[0].body).toContain("PyPI");
  });
});

describe("restateAcceptAsHtml", () => {
  it("rewrites a header the renderer would refuse", () => {
    const headers = new Headers({ Accept: "text/*" });
    restateAcceptAsHtml(headers);
    expect(headers.get("Accept")).toBe("text/html");
  });

  it("rewrites a markdown request so the renderer can still produce the 404", () => {
    const headers = new Headers({ Accept: "text/markdown" });
    restateAcceptAsHtml(headers);
    expect(headers.get("Accept")).toBe("text/html");
  });

  it("leaves a header the renderer already accepts", () => {
    for (const accept of ["text/html", "*/*", "text/html,application/xhtml+xml", "text/*, */*"]) {
      const headers = new Headers({ Accept: accept });
      restateAcceptAsHtml(headers);
      expect(headers.get("Accept")).toBe(accept);
    }
  });

  it("leaves a missing header alone, since the renderer defaults it to the catch-all", () => {
    const headers = new Headers();
    restateAcceptAsHtml(headers);
    expect(headers.get("Accept")).toBeNull();
  });
});

describe("notAcceptableResponse", () => {
  it("lists the representations in the order the caller produces them", async () => {
    expect(await notAcceptableResponse(["text/markdown"]).text()).toBe(
      "Not Acceptable\n\nAvailable: text/markdown\n",
    );
  });
});

async function expectFresh304(
  load: (conditional?: ConditionalHeaders) => Response,
  contentTypeOn304?: string,
) {
  const first = load();
  const etag = first.headers.get("ETag");
  const lastModified = first.headers.get("Last-Modified");
  expect(first.status).toBe(200);
  expect(etag).toMatch(/^"[0-9a-f]+"$/);
  expect(lastModified).toMatch(/GMT$/);

  const byTag = load({ ifNoneMatch: etag, ifModifiedSince: null });
  expect(byTag.status).toBe(304);
  expect(await byTag.text()).toBe("");
  expect(byTag.headers.get("ETag")).toBe(etag);
  expect(byTag.headers.get("Last-Modified")).toBe(lastModified);

  const byDate = load({ ifNoneMatch: null, ifModifiedSince: lastModified });
  expect(byDate.status).toBe(304);
  expect(await byDate.text()).toBe("");
  expect(byDate.headers.get("ETag")).toBe(etag);
  expect(byDate.headers.get("Last-Modified")).toBe(lastModified);

  if (contentTypeOn304 !== undefined) {
    expect(byTag.headers.get("Content-Type")).toBe(contentTypeOn304);
    expect(byDate.headers.get("Content-Type")).toBe(contentTypeOn304);
  }

  const bogus = load({ ifNoneMatch: null, ifModifiedSince: "not-a-date" });
  expect(bogus.status).toBe(200);
  expect(await bogus.text()).not.toBe("");
}

describe("content revision validators", () => {
  it("puts the HTML validator on the HTML page independently from Markdown", () => {
    const html = decorateHtmlResponse(rendered(200));
    const markdown = negotiateHomeRequest("text/markdown", null);
    expect(html.headers.get("Last-Modified")).toBe(httpDate(TEST_MANIFEST.landingHtml.revisedAt));
    expect(html.headers.get("ETag")).toBe(entityTag(TEST_MANIFEST.landingHtml.hash));
    expect(markdown?.headers.get("ETag")).toBe(entityTag(TEST_MANIFEST.landing.hash, "typescript"));
    expect(html.headers.get("ETag")).not.toBe(markdown?.headers.get("ETag"));
    expect(landingHtmlConditional(entityTag(TEST_MANIFEST.landing.hash), null)).toBeNull();
    expect(landingHtmlConditional(entityTag(TEST_MANIFEST.landingHtml.hash), null)?.status).toBe(
      304,
    );
  });

  it("returns 304 for a fresh HTML revalidation and 200 for a garbage date", async () => {
    const lastModified = decorateHtmlResponse(rendered(200)).headers.get("Last-Modified");
    const fresh = landingHtmlConditional(null, lastModified);
    expect(fresh?.status).toBe(304);
    expect(await fresh?.text()).toBe("");
    expect(fresh?.headers.get("Last-Modified")).toBe(lastModified);
    expect(fresh?.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(fresh?.headers.get("X-Frame-Options")).toBe("DENY");
    expect(fresh?.headers.get("Content-Security-Policy-Report-Only")).toContain(
      "frame-ancestors 'none'",
    );
    expect(landingHtmlConditional(null, "not-a-date")).toBeNull();
  });

  it("does not 304 markdown from If-Modified-Since, only from its language ETag", async () => {
    const python = negotiateHomeRequest("text/markdown", "python");
    const since = negotiateHomeRequest("text/markdown", "python", {
      ifNoneMatch: null,
      ifModifiedSince: python?.headers.get("Last-Modified") ?? null,
    });
    expect(since?.status).toBe(200);
    expect(await since?.text()).toContain("```python\n");

    const matched = negotiateHomeRequest("text/markdown", "python", {
      ifNoneMatch: python?.headers.get("ETag") ?? null,
      ifModifiedSince: null,
    });
    expect(matched?.status).toBe(304);
    expect(matched?.headers.get("Link")).toBe(LANDING_MARKDOWN_LINK);
    expect(matched?.headers.get("Vary")).toBe("Accept, Accept-Language");
    expect(matched?.headers.get("ETag")).toBe(python?.headers.get("ETag"));
    expect(await matched?.text()).toBe("");

    const twin = homeMarkdownDocumentResponse("python", {
      ifNoneMatch: python?.headers.get("ETag") ?? null,
      ifModifiedSince: null,
    });
    expect(twin.status).toBe(304);
    expect(twin.headers.get("Link")).toBe(LANDING_MARKDOWN_LINK);
    expect(twin.headers.get("Vary")).toBe("Accept-Language");
    expect(twin.headers.get("ETag")).toBe(python?.headers.get("ETag"));
    expect(await twin.text()).toBe("");

    const otherLanguage = negotiateHomeRequest("text/markdown", null, {
      ifNoneMatch: python?.headers.get("ETag") ?? null,
      ifModifiedSince: null,
    });
    expect(otherLanguage?.status).toBe(200);
    expect(await otherLanguage?.text()).toContain("```typescript\n");
  });

  it("304s on If-None-Match star, weak validators, and lists", async () => {
    const page = decorateHtmlResponse(rendered(200));
    const etag = page.headers.get("ETag");
    const lastModified = page.headers.get("Last-Modified");
    expect(etag).toMatch(/^"[0-9a-f]+"$/);
    const direct = conditionalResponse(
      { ifNoneMatch: "*", ifModifiedSince: null },
      revisionFor("landingHtml"),
      { honorModifiedSince: true },
    );
    expect(direct?.status).toBe(304);
    expect(direct?.headers.get("ETag")).toBe(etag);
    expect(direct?.headers.get("Last-Modified")).toBe(lastModified);
    for (const ifNoneMatch of ["*", `W/${etag}`, `"other", W/${etag}`]) {
      const response = landingHtmlConditional(ifNoneMatch, "not-a-date");
      expect(response?.status).toBe(304);
      expect(await response?.text()).toBe("");
      expect(response?.headers.get("ETag")).toBe(etag);
      expect(response?.headers.get("Last-Modified")).toBe(lastModified);
    }
  });

  it("304s llms, openapi, and sitemap on ETag or date, and ignores a garbage date", async () => {
    await expectFresh304(llmsProfileResponse);
    await expectFresh304(openApiResponse);
    await expectFresh304(sitemapResponse, "application/xml; charset=utf-8");
  });

  it.each([
    ["2026-12-07T11:38:38.392Z", "Mon, 07 Dec 2026 11:38:38 GMT", "Mon, 07 Dec 2026 11:38:37 GMT"],
    ["2026-12-07T11:38:45.142Z", "Mon, 07 Dec 2026 11:38:45 GMT", "Mon, 07 Dec 2026 11:38:44 GMT"],
  ])(
    "matches the advertised second of fractional revision %s",
    (revisedAt, expectedDate, priorDate) => {
      const revision = { ...revisionFor("llms"), revisedAt };
      const options = { honorModifiedSince: true };
      const lastModified = httpDate(revision.revisedAt);
      expect(lastModified).toBe(expectedDate);
      expect(
        conditionalResponse({ ifNoneMatch: null, ifModifiedSince: lastModified }, revision, options)
          ?.status,
      ).toBe(304);
      expect(
        conditionalResponse({ ifNoneMatch: null, ifModifiedSince: priorDate }, revision, options),
      ).toBeNull();
    },
  );

  it("keeps the report-only policy off document and discovery responses", () => {
    const sniffed = [
      homeMarkdownResponse(null),
      llmsProfileResponse(),
      openApiResponse(),
      agentInstructionsResponse(),
    ];
    for (const response of [...sniffed, sitemapResponse()]) {
      expect(response.headers.get("X-Frame-Options")).toBeNull();
      expect(response.headers.get("Content-Security-Policy-Report-Only")).toBeNull();
    }
    for (const response of sniffed) {
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("304s /agents.md when the client already has that date", async () => {
    const first = agentInstructionsResponse();
    const second = agentInstructionsResponse({
      ifNoneMatch: null,
      ifModifiedSince: first.headers.get("Last-Modified"),
    });
    expect(second.status).toBe(304);
    expect(second.headers.get("Link")).toBe(MARKDOWN_LINK);
    expect(await second.text()).toBe("");
  });

  it("keeps one sitemap lastmod across reads and aligns the homepage with its HTTP date", async () => {
    const first = sitemapResponse();
    const second = sitemapResponse();
    const xml = await first.text();
    expect(xml).toBe(await second.text());
    expect([...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1])).toEqual([
      `${SITE_ORIGIN}/`,
      `${SITE_ORIGIN}/llms.txt`,
      `${SITE_ORIGIN}/agents.md`,
      `${SITE_ORIGIN}/openapi.json`,
    ]);
    expect(openApiResponse().headers.get("Link")).toBeNull();
    expect(first.headers.get("Last-Modified")).toBe(second.headers.get("Last-Modified"));
    const homepage = xml.match(/<loc>[^<]*\/<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/);
    const landingModified = decorateHtmlResponse(rendered(200)).headers.get("Last-Modified");
    expect(new Date(homepage?.[1] ?? "").toUTCString()).toBe(landingModified);
    const preview = sitemapResponse(
      { ifNoneMatch: null, ifModifiedSince: null },
      "https://preview.example",
    );
    expect(await preview.text()).toContain("<loc>https://preview.example/</loc>");
    expect(preview.headers.get("Vary")).toBeNull();
  });

  it("publishes the production origin as the single site origin", () => {
    expect(SITE_ORIGIN).toBe("https://pr-agent-prathamdby.vercel.app");
    expect(new URL(SITE_ORIGIN).protocol).toBe("https:");
    expect(SITE_ORIGIN.endsWith("/")).toBe(false);
  });

  it("answers discovery documents with the production origin", async () => {
    const xml = await sitemapResponse().text();
    expect(xml).toContain(`<loc>${SITE_ORIGIN}/</loc>`);
    expect(xml).toContain(`<loc>${SITE_ORIGIN}/llms.txt</loc>`);
    expect(xml).not.toContain("<loc>http://");
    const robots = renderRobotsTxt();
    expect(robots).toContain(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`);
    expect(robots).toContain(`Agentmap: ${SITE_ORIGIN}${AI_CATALOG.path}`);
    expect(robots).toContain(`${SITE_ORIGIN}/index.md`);
    expect(robots).not.toContain("http://");
  });

  it("builds every JSON-LD URL and id from the site origin", () => {
    const graphs = jsonLdGraphs(TEST_MANIFEST.landing.revisedAt);
    expect(graphs[1]).toMatchObject({ dateModified: TEST_MANIFEST.landing.revisedAt });
    const ids = ["software", "website", "organization", "faq", "alternatives"].map(
      (fragment) => `${SITE_ORIGIN}/#${fragment}`,
    );
    expect(graphs.map((node) => node["@id"])).toEqual(ids);
    expect(graphs[0]).toMatchObject({
      "@type": "SoftwareApplication",
      url: SITE_ORIGIN,
      screenshot: `${SITE_ORIGIN}/og-image.png`,
      codeRepository: "https://github.com/prathamdby/pr-agent",
      alternateName: ["pr-agent", "PR Agent by prathamdby"],
      author: { "@id": ids[2] },
      sameAs: ["https://github.com/prathamdby/pr-agent"],
    });
    expect(graphs[1]).toMatchObject({
      "@type": "WebSite",
      url: SITE_ORIGIN,
      inLanguage: "en",
      about: { "@id": ids[0] },
      publisher: { "@id": ids[2] },
      sameAs: ["https://github.com/prathamdby/pr-agent"],
      potentialAction: {
        target: { urlTemplate: `${SITE_ORIGIN}/llms?query={search_term_string}` },
      },
    });
    expect(graphs[2]).toMatchObject({
      "@type": "Organization",
      name: "prathamdby",
      url: "https://github.com/prathamdby",
      logo: `${SITE_ORIGIN}/apple-touch-icon.png`,
      sameAs: ["https://github.com/prathamdby/pr-agent", SITE_ORIGIN, "https://x.com/prathamdby"],
    });
  });

  it("detects not found matches from the router status or flag", () => {
    expect(isNotFoundMatch([{ status: "notFound" }])).toBe(true);
    expect(isNotFoundMatch([{ _notFound: true, status: "matched" }])).toBe(true);
    expect(isNotFoundMatch([{ status: "matched" }])).toBe(false);
  });

  it("renders indexable head metadata with canonical and manifest links", () => {
    const { meta, links } = seoHead(false, "/assets/app.css");
    expect(meta).toEqual(
      expect.arrayContaining([
        { title: SEO_TITLE },
        { property: "og:url", content: `${SITE_ORIGIN}/` },
        { property: "og:image", content: `${SITE_ORIGIN}/og-image.png` },
      ]),
    );
    const robots = meta.find((entry) => "name" in entry && entry.name === "robots");
    expect(robots).toMatchObject({ content: expect.stringMatching(/^index, follow/) });
    expect(links).toEqual(
      expect.arrayContaining([
        { rel: "canonical", href: `${SITE_ORIGIN}/` },
        { rel: "manifest", href: "/site.webmanifest" },
        { rel: "stylesheet", href: "/assets/app.css" },
      ]),
    );
  });

  it("renders noindex 404 metadata without canonical or og:url", () => {
    const { meta, links } = seoHead(true, "/assets/app.css");
    expect(meta).toContainEqual({ name: "robots", content: "noindex, follow" });
    expect(meta.some((entry) => "property" in entry && entry.property === "og:url")).toBe(false);
    expect(links.some((entry) => "rel" in entry && entry.rel === "canonical")).toBe(false);
    expect(links).toContainEqual({ rel: "manifest", href: "/site.webmanifest" });
  });

  it("serves the web manifest with resolvable icon paths", async () => {
    const response = siteManifestResponse();
    expect(response.headers.get("Content-Type")).toBe("application/manifest+json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );
    const manifest = siteManifest();
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.map((icon) => icon.src)).toEqual([
      "/favicon.png",
      "/apple-touch-icon.png",
    ]);
    for (const icon of manifest.icons) {
      expect(fs.existsSync(path.join(process.cwd(), "site/public", icon.src))).toBe(true);
    }
    expect(JSON.parse(await response.text())).toEqual(manifest);
  });

  it("publishes the qualified title and updated FAQ in discovery metadata", () => {
    expect(SEO_TITLE).toBe("PR Agent by prathamdby | Self-hosted AI review for GitHub");
    const faq = jsonLdGraphs().find((node) => node["@type"] === "FAQPage");
    expect(faq).toMatchObject({
      mainEntity: expect.arrayContaining([
        {
          "@type": "Question",
          name: "Is this the PR-Agent project that started at CodiumAI?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "No. This is PR Agent by prathamdby, the MIT-licensed GitHub App at github.com/prathamdby/pr-agent. Run it with Docker Compose and your own model keys. The community-maintained PR-Agent project that started at CodiumAI is a separate repository.",
          },
        },
        {
          "@type": "Question",
          name: "Does PR Agent replace Cursor Bugbot?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Both comment on GitHub pull requests. Bugbot also offers fixes in the Cursor editor and its background agent. Choose PR Agent if you want to run the reviewer yourself and bring your own model keys.",
          },
        },
        {
          "@type": "Question",
          name: "How does PR Agent compare to Greptile?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Greptile indexes whole repositories and offers a self-hosted option. PR Agent reviews each pull request from the branch and what changed. Choose PR Agent if you want MIT-licensed software you can deploy and a model provider you can choose.",
          },
        },
      ]),
    });
  });

  it("takes an explicit origin for sitemap and robots documents", async () => {
    const origin = "https://preview.example";
    const xml = await sitemapResponse({ ifNoneMatch: null, ifModifiedSince: null }, origin).text();
    expect(xml).toContain("<loc>https://preview.example/</loc>");
    expect(xml).not.toContain(SITE_ORIGIN);
    const body = renderRobotsTxt(origin);
    expect(body).toContain("Sitemap: https://preview.example/sitemap.xml");
    expect(body).toContain(`Agentmap: https://preview.example${AI_CATALOG.path}`);
    expect(body).not.toContain(SITE_ORIGIN);
  });

  it("serves /llms.txt with the committed revision rather than a clock", () => {
    const response = llmsProfileResponse();
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Last-Modified")).toMatch(/GMT$/);
    expect(response.headers.get("ETag")).toMatch(/^"[0-9a-f]+"$/);
    expect(response.headers.get("Link")).toBeNull();
  });
});
