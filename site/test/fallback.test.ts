import { afterAll, describe, expect, it, mock } from "bun:test";

const realStaticHtml = await import("../lib/staticHtml.ts");

mock.module("../lib/staticHtml.ts", () => ({
  readBuiltHtml: () => null,
}));

const { GET: homeGet } = await import("../api/home.ts");
const { GET: notFoundGet } = await import("../api/not-found.ts");

afterAll(() => {
  mock.module("../lib/staticHtml.ts", () => realStaticHtml);
});

describe("missing built HTML fallback", () => {
  it("redirects / to index.html when the prerendered page is missing", () => {
    const response = homeGet(
      new Request("https://example.test/", { headers: { Accept: "text/html" } }),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://example.test/index.html");
  });

  it("serves an inline noindex 404 page when 404.html is missing", async () => {
    const response = notFoundGet(
      new Request("https://example.test/api/not-found?path=missing", {
        headers: { Accept: "text/html" },
      }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const body = await response.text();
    expect(body).toContain("404 Not Found");
    expect(body).toContain('name="robots" content="noindex, follow"');
    expect(body).not.toContain("canonical");
  });
});
