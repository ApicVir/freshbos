import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/plugins/:id/sync: runs it now instead of at the next hour. */
export const Route = createFileRoute("/api/plugins/$id/sync")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => callDb(request, "plugins.sync", { id: params.id }),
    }),
  },
});
