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
import { SITE_ORIGIN, X_HANDLE } from "@/lib/site";
import { renderThemeScript } from "@/lib/theme";
import appCss from "./globals.css?url";

const SITE_ROOT = `${SITE_ORIGIN}/`;
const OG_IMAGE = `${SITE_ORIGIN}/og-image.png`;
const ROBOTS_INDEX = "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1";
const ROBOTS_NOINDEX = "noindex, follow";

export const Route = createRootRoute({
  head: ({ matches }) => {
    const notFound = matches.some(
      (match) => match["_notFound"] === true || match.status === "notFound",
    );
    return {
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
          content: notFound ? ROBOTS_NOINDEX : ROBOTS_INDEX,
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
        ...(notFound
          ? []
          : [
              {
                property: "og:url",
                content: SITE_ROOT,
              },
            ]),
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
          content: OG_IMAGE,
        },
        {
          property: "og:image:type",
          content: "image/png",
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
          name: "twitter:site",
          content: X_HANDLE,
        },
        {
          name: "twitter:creator",
          content: X_HANDLE,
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
          content: OG_IMAGE,
        },
        {
          name: "twitter:image:alt",
          content: HERO_HEADING,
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
        ...(notFound
          ? []
          : [
              {
                rel: "canonical",
                href: SITE_ROOT,
              },
            ]),
        {
          rel: "icon",
          href: "/favicon.png",
          type: "image/png",
          sizes: "32x32",
        },
        {
          rel: "apple-touch-icon",
          href: "/apple-touch-icon.png",
          sizes: "180x180",
        },
        {
          rel: "manifest",
          href: "/site.webmanifest",
        },
        {
          rel: "alternate",
          type: LANDING_PAGE_MARKDOWN.mediaType,
          href: resourceUrl(LANDING_PAGE_MARKDOWN, SITE_ORIGIN),
          title: LANDING_PAGE_MARKDOWN.title,
        },
        {
          rel: "describedby",
          type: LLMS_TXT_PROFILE.mediaType,
          href: resourceUrl(LLMS_TXT_PROFILE, SITE_ORIGIN),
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
    };
  },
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
