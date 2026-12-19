import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { SectionPrefetch } from "@/components/deferred-sections";
import { NotFound } from "@/components/not-found";
import { DocumentScrollBar } from "@/components/scroll-area";
import { renderWebMcpScript } from "@/lib/webMcp";
import { seoHead } from "@/lib/seo";
import { renderThemeScript } from "@/lib/theme";
import appCss from "./globals.css?url";

export const Route = createRootRoute({
  head: ({ matches }) => {
    const notFound = matches.some(
      (match) => match["_notFound"] === true || match.status === "notFound",
    );
    return seoHead(notFound, appCss);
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
