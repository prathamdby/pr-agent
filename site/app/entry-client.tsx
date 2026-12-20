import { RouterProvider } from "@tanstack/react-router";
import { createRoot, hydrateRoot } from "react-dom/client";
import "./globals.css";
import { createApp } from "./router";
import { startAnalytics } from "./start-analytics";

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Missing #root");
}
const { router } = createApp();
await router.load();
const app = <RouterProvider router={router} />;
if (container.hasChildNodes()) {
  hydrateRoot(container, app);
} else {
  createRoot(container).render(app);
}
startAnalytics();
