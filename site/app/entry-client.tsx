import { RouterProvider } from "@tanstack/react-router";
import { hydrateRoot } from "react-dom/client";
import "./globals.css";
import { createApp } from "./router";
import { startAnalytics } from "./start-analytics";

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Missing #root");
}
const { router } = createApp();
await router.load();
hydrateRoot(container, <RouterProvider router={router} />);
startAnalytics();
