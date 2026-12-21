import { SITE_ROUTES } from "../lib/routeManifest.ts";

function parseOrigin(argv) {
  const urlFlagIndex = argv.indexOf("--url");
  const candidate = urlFlagIndex !== -1 ? argv[urlFlagIndex + 1] : argv[0];
  if (!candidate) {
    throw new Error("Usage: bun scripts/check-preview.mjs [--url] <origin>");
  }
  const parsed = new URL(candidate);
  return parsed.origin;
}

function requestHeaders(extra = {}) {
  const headers = new Headers(extra);
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (bypass && bypass.trim() !== "") {
    headers.set("x-vercel-protection-bypass", bypass.trim());
  }
  return headers;
}

function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function fetchChecked(origin, pathname, init = {}) {
  const response = await fetch(`${origin}${pathname}`, {
    redirect: "manual",
    ...init,
    headers: requestHeaders(init.headers),
  });
  return response;
}

async function runPreviewMatrix(origin) {
  const checks = [];

  for (const route of SITE_ROUTES) {
    if (route.kind === "mcp") {
      const getRes = await fetchChecked(origin, route.pathname);
      assertCondition(
        getRes.status === 405,
        `GET ${route.pathname} expected 405, got ${getRes.status}`,
      );
      assertCondition(
        getRes.headers.get("allow") === "POST",
        `GET ${route.pathname} missing Allow: POST`,
      );

      const headRes = await fetchChecked(origin, route.pathname, { method: "HEAD" });
      assertCondition(
        headRes.status === 405,
        `HEAD ${route.pathname} expected 405, got ${headRes.status}`,
      );
      assertCondition(
        (await headRes.text()) === "",
        `HEAD ${route.pathname} returned non-empty body`,
      );

      const postRes = await fetchChecked(origin, route.pathname, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assertCondition(
        postRes.status === 200,
        `POST ${route.pathname} expected 200, got ${postRes.status}`,
      );
      const payload = await postRes.json();
      assertCondition(
        payload.jsonrpc === "2.0" && payload.id === 1,
        `POST ${route.pathname} bad JSON-RPC`,
      );
      checks.push(`OK ${route.pathname} (GET/HEAD 405, POST 200)`);
      continue;
    }

    const getRes = await fetchChecked(origin, route.pathname, {
      headers: route.pathname === "/" ? { Accept: "text/html" } : {},
    });
    assertCondition(
      getRes.status === 200,
      `GET ${route.pathname} expected 200, got ${getRes.status}`,
    );

    const headRes = await fetchChecked(origin, route.pathname, {
      method: "HEAD",
      headers: route.pathname === "/" ? { Accept: "text/html" } : {},
    });
    assertCondition(
      headRes.status === 200,
      `HEAD ${route.pathname} expected 200, got ${headRes.status}`,
    );
    assertCondition(
      (await headRes.text()) === "",
      `HEAD ${route.pathname} returned non-empty body`,
    );
    assertCondition(
      headRes.headers.get("content-type") === getRes.headers.get("content-type"),
      `HEAD ${route.pathname} content-type mismatch`,
    );

    const post405 = await fetchChecked(origin, route.pathname, { method: "POST" });
    assertCondition(
      post405.status === 405,
      `POST ${route.pathname} expected 405, got ${post405.status}`,
    );
    checks.push(`OK ${route.pathname}`);
  }

  for (const attempt of [1, 2]) {
    const htmlRes = await fetchChecked(origin, "/", { headers: { Accept: "text/html" } });
    assertCondition(htmlRes.status === 200, `HTML pass ${attempt} expected 200`);
    assertCondition(
      (htmlRes.headers.get("content-type") ?? "").includes("text/html"),
      `HTML pass ${attempt} wrong type`,
    );
    const etag = htmlRes.headers.get("etag");
    if (etag) {
      const reval = await fetchChecked(origin, "/", {
        headers: { Accept: "text/html", "If-None-Match": etag },
      });
      assertCondition(reval.status === 304, `HTML 304 expected 304, got ${reval.status}`);
    }

    const pyMd = await fetchChecked(origin, "/", {
      headers: { Accept: "text/markdown", "Accept-Language": "en-US, python" },
    });
    assertCondition(pyMd.status === 200, `Markdown python pass ${attempt} expected 200`);
    assertCondition(
      (await pyMd.text()).includes("```python\n"),
      `Markdown python pass ${attempt} missing python`,
    );

    const goMd = await fetchChecked(origin, "/", {
      headers: { Accept: "text/markdown", "Accept-Language": "go" },
    });
    assertCondition(goMd.status === 200, `Markdown go pass ${attempt} expected 200`);
    assertCondition(
      (await goMd.text()).includes("```go\n"),
      `Markdown go pass ${attempt} missing go`,
    );
  }

  const notAcceptable = await fetchChecked(origin, "/", { headers: { Accept: "application/pdf" } });
  assertCondition(
    notAcceptable.status === 406,
    `GET / Accept: application/pdf expected 406, got ${notAcceptable.status}`,
  );

  const repeatedQuery = await fetchChecked(origin, "/llms?query=deploy&query=ignored&doc=robots");
  assertCondition(repeatedQuery.status === 200, `GET /llms repeated query expected 200`);
  const encodedQuery = await fetchChecked(origin, "/llms/json?query=self%2Dhost%20docker");
  assertCondition(encodedQuery.status === 200, `GET /llms/json encoded query expected 200`);

  const nonPublicPaths = [
    "/api",
    "/api/",
    "/api/site",
    "/api/site.ts",
    "/api/home",
    "/api/document?doc=robots",
    "/api/__route/home",
    "/missing-route",
    "/missing-route?path=wrong",
    "/.well-known/missing",
    "/indexXmd",
    "/constructor",
    "/__proto__",
    "/a%60b",
    "/a%2Fb",
    "/a%252Fb",
  ];

  for (const probe of nonPublicPaths) {
    const mdRes = await fetchChecked(origin, probe, { headers: { Accept: "text/markdown" } });
    assertCondition(mdRes.status === 404, `GET ${probe} (md) expected 404, got ${mdRes.status}`);
    const body = await mdRes.text();
    if (probe === "/missing-route?path=wrong") {
      assertCondition(
        body.includes("`/missing-route`"),
        `${probe} did not preserve /missing-route`,
      );
    }
    if (probe === "/a%60b") {
      assertCondition(body.includes("`/a%60b`"), `${probe} lost percent encoding`);
    }
    const htmlRes = await fetchChecked(origin, probe, { headers: { Accept: "text/html" } });
    assertCondition(
      htmlRes.status === 404,
      `GET ${probe} (html) expected 404, got ${htmlRes.status}`,
    );
    const headRes = await fetchChecked(origin, probe, {
      method: "HEAD",
      headers: { Accept: "text/html" },
    });
    assertCondition(headRes.status === 404, `HEAD ${probe} expected 404, got ${headRes.status}`);
    assertCondition((await headRes.text()) === "", `HEAD ${probe} returned non-empty body`);
  }

  console.log(
    `Preview smoke passed against ${origin} (${checks.length} routes + ${nonPublicPaths.length} recovery probes).`,
  );
}

const origin = parseOrigin(process.argv.slice(2));
await runPreviewMatrix(origin);
