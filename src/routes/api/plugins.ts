import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../server/rpc";

/** GET /api/plugins: the plugins of this install, and the signed-in person's own connections. */
export const Route = createFileRoute("/api/plugins")({
  server: {
    handlers: apiHandlers({ GET: ({ request }) => callDb(request, "plugins.list", {}) }),
  },
});
