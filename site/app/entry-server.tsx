import { RouterProvider } from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { isNotFoundMatch } from "@/lib/seo";
import { memoryApp } from "./router";

export async function renderApp(pathname: string) {
  const { router } = memoryApp(pathname);
  await router.load();
  const appHtml = renderToString(<RouterProvider router={router} />);
  const notFound = isNotFoundMatch(router.state.matches);
  return { appHtml, notFound };
}
