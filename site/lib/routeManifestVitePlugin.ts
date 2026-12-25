import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin, ViteDevServer } from "vite";
import { buildRevisionManifest, stableDocumentBodies } from "./contentRevisionCheck.ts";
import type { RevisionDateMap } from "./contentRevision.ts";
import { setRuntimeContentRevisionManifest } from "./contentRevisionStore.ts";
import { renderHtmlDocument } from "./htmlDocument.ts";
import { renderJsonLdScript } from "./jsonLd.ts";
import { handleNotFoundRequest, handleSiteRequest } from "./routeDispatcher.ts";
import { SITE_ROUTES_BY_PATH, type HtmlDocuments } from "./routeManifest.ts";

const MAX_DEV_BODY_BYTES = 128 * 1024;
const DIRECT_API_PATTERN = /^\/api(?:\/|$)/;

type RenderAppModule = {
  readonly renderApp?: (pathname: string) => Promise<{ appHtml: string; notFound: boolean }>;
};

export type RouteManifestVitePluginOptions = {
  readonly revisionDates: RevisionDateMap;
};

function requestOrigin(req: IncomingMessage): string {
  const host = req.headers.host ?? "127.0.0.1";
  return `http://${host}`;
}

function requestPathname(rawUrl: string): string {
  const queryStart = rawUrl.indexOf("?");
  return queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart);
}

function toWebHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function readRequestBody(req: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<unknown>) {
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : Buffer.alloc(0);
    if (total < MAX_DEV_BODY_BYTES) {
      const remaining = MAX_DEV_BODY_BYTES - total;
      chunks.push(buf.byteLength > remaining ? buf.subarray(0, remaining) : buf);
      total += Math.min(buf.byteLength, remaining);
    }
  }
  const combined = Buffer.concat(chunks, total);
  const copy = new Uint8Array(new ArrayBuffer(combined.byteLength));
  copy.set(combined);
  return copy;
}

async function toWebRequest(req: IncomingMessage, rawUrl: string): Promise<Request> {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(rawUrl, requestOrigin(req));
  const headers = toWebHeaders(req);
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  const body = await readRequestBody(req);
  return new Request(url, { method, headers, body });
}

function applyDevHtmlHeaders(response: Response): Response {
  const contentType = response.headers.get("Content-Type") ?? "";
  if (!contentType.toLowerCase().startsWith("text/html")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.delete("ETag");
  headers.delete("Last-Modified");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (response.body === null) {
    res.end();
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  res.end(bytes);
}

async function renderDevHtml(
  server: ViteDevServer,
  requestUrl: string,
  notFound: boolean,
  revisionDates: RevisionDateMap,
): Promise<string> {
  const loaded = (await server.ssrLoadModule("/app/entry-server.tsx")) as RenderAppModule;
  if (typeof loaded.renderApp !== "function") {
    throw new Error("Dev SSR entry /app/entry-server.tsx did not export renderApp");
  }
  const rendered = await loaded.renderApp(notFound ? "/__not-found__" : "/");
  const documentHtml = renderHtmlDocument({
    appHtml: rendered.appHtml,
    notFound,
    entryScript: "/app/entry-client.tsx",
    preloadScripts: [],
    css: [],
    includeAnalytics: false,
    moduleAsync: false,
    jsonLd: notFound ? undefined : renderJsonLdScript(revisionDates.landing),
  });
  return await server.transformIndexHtml(requestUrl, documentHtml);
}

function devHtmlDocuments(
  server: ViteDevServer,
  requestUrl: string,
  revisionDates: RevisionDateMap,
): HtmlDocuments {
  return {
    index: () => renderDevHtml(server, requestUrl, false, revisionDates),
    notFound: () => renderDevHtml(server, requestUrl, true, revisionDates),
  };
}

export function routeManifestVitePlugin(options: RouteManifestVitePluginOptions): Plugin {
  const devManifest = buildRevisionManifest(
    options.revisionDates,
    Buffer.from("dev"),
    stableDocumentBodies(options.revisionDates),
  );

  return {
    name: "site-route-manifest-dev",
    apply: "serve",
    configureServer(server) {
      setRuntimeContentRevisionManifest(devManifest);

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? "/";
        const pathname = requestPathname(rawUrl);
        if (!SITE_ROUTES_BY_PATH.has(pathname) && !DIRECT_API_PATTERN.test(pathname)) {
          next();
          return;
        }
        void (async () => {
          try {
            const webRequest = await toWebRequest(req, rawUrl);
            const documents = devHtmlDocuments(server, rawUrl, options.revisionDates);
            const response = DIRECT_API_PATTERN.test(pathname)
              ? await handleNotFoundRequest(webRequest, pathname, documents)
              : await handleSiteRequest(webRequest, documents, { skipHtmlConditional: true });
            await sendWebResponse(res, applyDevHtmlHeaders(response));
          } catch (error) {
            if (error instanceof Error) {
              server.ssrFixStacktrace(error);
            }
            next(error);
          }
        })();
      });

      return () => {
        server.middlewares.use((req, res, next) => {
          const rawUrl = req.url ?? "/";
          const pathname = requestPathname(rawUrl);
          void (async () => {
            try {
              const webRequest = await toWebRequest(req, rawUrl);
              const documents = devHtmlDocuments(server, rawUrl, options.revisionDates);
              const response = await handleNotFoundRequest(webRequest, pathname, documents);
              await sendWebResponse(res, applyDevHtmlHeaders(response));
            } catch (error) {
              if (error instanceof Error) {
                server.ssrFixStacktrace(error);
              }
              next(error);
            }
          })();
        });
      };
    },
  };
}
