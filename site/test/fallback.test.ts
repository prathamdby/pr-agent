import { afterAll, describe, expect, it, mock } from "bun:test";

const realStaticHtml = await import("../lib/staticHtml.ts");
const realRevisionStore = await import("../lib/contentRevisionStore.ts");

let revisionReads = 0;

mock.module("../lib/staticHtml.ts", () => ({
  readBuiltHtml: () => null,
}));

mock.module("../lib/contentRevisionStore.ts", () => ({
  ...realRevisionStore,
  getContentRevisionManifest: () => {
    revisionReads += 1;
    throw new Error("content revision manifest is unavailable in fallback test");
  },
  revisionFor: () => {
    revisionReads += 1;
    throw new Error("content revision manifest is unavailable in fallback test");
  },
}));

const { GET: homeGet } = await import("../api/home.ts");
const { GET: notFoundGet } = await import("../api/not-found.ts");

afterAll(() => {
  mock.module("../lib/staticHtml.ts", () => realStaticHtml);
  mock.module("../lib/contentRevisionStore.ts", () => realRevisionStore);
});

describe("missing built HTML fallback", () => {
  it("redirects / to index.html without reading content revisions when prerendered HTML is missing", () => {
    revisionReads = 0;
    const response = homeGet(
      new Request("https://example.test/", { headers: { Accept: "text/html" } }),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://example.test/index.html");
    expect(revisionReads).toBe(0);
  });

  it("serves an inline noindex 404 page without reading content revisions when 404.html is missing", async () => {
    revisionReads = 0;
    const response = notFoundGet(
      new Request("https://example.test/api/not-found?path=missing", {
        headers: { Accept: "text/html" },
      }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(revisionReads).toBe(0);
    const body = await response.text();
    expect(body).toContain("404 Not Found");
    expect(body).toContain('name="robots" content="noindex, follow"');
    expect(body).not.toContain("canonical");
  });
});
