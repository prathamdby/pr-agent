import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { SectionPrefetch } from "@/components/deferred-sections";
import { NotFound } from "@/components/not-found";
import { DocumentScrollBar } from "@/components/scroll-area";
import {
  AI_CATALOG,
  API_CATALOG,
  LANDING_PAGE_MARKDOWN,
  LLMS_TXT_PROFILE,
  resourceUrl,
} from "@/lib/agentResources";
import { renderWebMcpScript } from "@/lib/webMcp";
import { HERO_HEADING } from "@/lib/content";
import { PRODUCT_NAME, SEO_DESCRIPTION, SEO_KEYWORDS, SEO_TITLE } from "@/lib/seo";
import { pageOrigin } from "@/lib/site";
import { renderThemeScript } from "@/lib/theme";
import appCss from "./globals.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      { title: SEO_TITLE },
      {
        name: "description",
        content: SEO_DESCRIPTION,
      },
      {
        name: "keywords",
        content: SEO_KEYWORDS.join(", "),
      },
      {
        name: "application-name",
        content: PRODUCT_NAME,
      },
      {
        name: "theme-color",
        content: "#ffffff",
      },
      {
        name: "robots",
        content: "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1",
      },
      {
        property: "og:title",
        content: SEO_TITLE,
      },
      {
        property: "og:description",
        content: SEO_DESCRIPTION,
      },
      {
        property: "og:type",
        content: "website",
      },
      {
        property: "og:url",
        content: `${pageOrigin()}/`,
      },
      {
        property: "og:site_name",
        content: PRODUCT_NAME,
      },
      {
        property: "og:locale",
        content: "en_US",
      },
      {
        property: "og:image",
        content: `${pageOrigin()}/og-image.png`,
      },
      {
        property: "og:image:width",
        content: "1200",
      },
      {
        property: "og:image:height",
        content: "630",
      },
      {
        property: "og:image:alt",
        content: HERO_HEADING,
      },
      {
        name: "twitter:card",
        content: "summary_large_image",
      },
      {
        name: "twitter:title",
        content: SEO_TITLE,
      },
      {
        name: "twitter:description",
        content: SEO_DESCRIPTION,
      },
      {
        name: "twitter:image",
        content: `${pageOrigin()}/og-image.png`,
      },
    ],
    links: [
      {
        rel: "preload",
        href: "/fonts/Allo-Variable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      {
        rel: "stylesheet",
        href: appCss,
      },
      {
        rel: "canonical",
        href: `${pageOrigin()}/`,
      },
      {
        rel: "icon",
        href: "/favicon.png",
      },
      {
        rel: "apple-touch-icon",
        href: "/apple-touch-icon.png",
      },
      {
        rel: "alternate",
        type: LANDING_PAGE_MARKDOWN.mediaType,
        href: resourceUrl(LANDING_PAGE_MARKDOWN, pageOrigin()),
        title: LANDING_PAGE_MARKDOWN.title,
      },
      {
        rel: "describedby",
        type: LLMS_TXT_PROFILE.mediaType,
        href: resourceUrl(LLMS_TXT_PROFILE, pageOrigin()),
        title: LLMS_TXT_PROFILE.title,
      },
      {
        rel: "api-catalog",
        type: API_CATALOG.mediaType,
        href: API_CATALOG.path,
      },
      {
        rel: "ai-catalog",
        type: AI_CATALOG.mediaType,
        href: AI_CATALOG.path,
      },
    ],
  }),
  component: RootLayout,
  notFoundComponent: NotFound,
});

function RootLayout() {
  return (
    <html lang="en" className="scroll-root" suppressHydrationWarning>
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: renderThemeScript() }} />
        <script
          dangerouslySetInnerHTML={{
            __html:
              'window.va=window.va||function(){(window.vaq=window.vaq||[]).push(arguments)};function loadInsights(){var script=document.createElement("script");script.src="/_vercel/insights/script.js";script.defer=!0;document.head.appendChild(script)}if(document.readyState==="complete")loadInsights();else addEventListener("load",loadInsights,{once:!0});',
          }}
        />
      </head>
      <body className="min-h-svh bg-bg text-text">
        <SectionPrefetch />
        <a href="#main-content" className="skip-link">
          Skip to content
        </a>
        <div className="page-frame">
          <Outlet />
        </div>
        <DocumentScrollBar />
        <script dangerouslySetInnerHTML={{ __html: renderWebMcpScript() }} />
        <Scripts />
      </body>
    </html>
  );
}
