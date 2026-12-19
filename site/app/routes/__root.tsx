import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { Outlet, createRootRouteWithContext, useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import { NotFound } from "@/components/not-found";
import { DocumentScrollBar } from "@/components/scroll-area";
import { isNotFoundMatch, seoHead } from "@/lib/seo";

type RouterContext = { readonly queryClient: QueryClient };

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
  notFoundComponent: NotFound,
});

function HeadSync() {
  const notFound = useRouterState({ select: (state) => isNotFoundMatch(state.matches) });
  useEffect(() => {
    const head = seoHead(notFound, "");
    const robots = head.meta.find((entry) => "name" in entry && entry.name === "robots");
    const ogUrl = head.meta.find((entry) => "property" in entry && entry.property === "og:url");
    const canonical = head.links.find((entry) => entry.rel === "canonical");

    const robotsTag = document.querySelector('meta[name="robots"]');
    if (
      robots !== undefined &&
      "content" in robots &&
      typeof robots.content === "string" &&
      robotsTag !== null
    ) {
      robotsTag.setAttribute("content", robots.content);
    }

    let ogUrlTag = document.querySelector('meta[property="og:url"]');
    if (ogUrl !== undefined && "content" in ogUrl && typeof ogUrl.content === "string") {
      if (ogUrlTag === null) {
        ogUrlTag = document.createElement("meta");
        ogUrlTag.setAttribute("property", "og:url");
        document.head.appendChild(ogUrlTag);
      }
      ogUrlTag.setAttribute("content", ogUrl.content);
    } else {
      ogUrlTag?.remove();
    }

    let canonicalTag = document.querySelector('link[rel="canonical"]');
    if (canonical !== undefined && "href" in canonical && typeof canonical.href === "string") {
      if (canonicalTag === null) {
        canonicalTag = document.createElement("link");
        canonicalTag.setAttribute("rel", "canonical");
        document.head.appendChild(canonicalTag);
      }
      canonicalTag.setAttribute("href", canonical.href);
    } else {
      canonicalTag?.remove();
    }
  }, [notFound]);
  return null;
}

function RootLayout() {
  const { queryClient } = Route.useRouteContext();
  return (
    <QueryClientProvider client={queryClient}>
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <div className="page-frame">
        <Outlet />
      </div>
      <DocumentScrollBar />
      <HeadSync />
    </QueryClientProvider>
  );
}
