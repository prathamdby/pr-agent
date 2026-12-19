import { createFileRoute } from "@tanstack/react-router";
import { renderRobotsTxt } from "@/lib/discovery";

export const Route = createFileRoute("/robots.txt")({
  server: {
    handlers: {
      GET: () => {
        const headers = new Headers({
          "Content-Type": "text/plain; charset=utf-8",
        });
        return new Response(renderRobotsTxt(), { headers });
      },
    },
  },
});
