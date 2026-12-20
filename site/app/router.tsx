import { createMemoryHistory, createRouter, type RouterHistory } from "@tanstack/react-router";
import { routeTree } from "../routeTree.gen";

export function createApp({ history }: { readonly history?: RouterHistory } = {}) {
  const router = createRouter({
    routeTree,
    history,
    defaultPreload: "intent",
    defaultPreloadDelay: 50,
    defaultPreloadStaleTime: 0,
    scrollRestoration: true,
  });
  router.ssr = { manifest: undefined };
  return { router };
}

export function memoryApp(pathname: string) {
  return createApp({ history: createMemoryHistory({ initialEntries: [pathname] }) });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createApp>["router"];
  }
}
