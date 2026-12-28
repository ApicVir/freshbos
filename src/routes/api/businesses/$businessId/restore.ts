import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/businesses/:businessId/restore: runs in the business you're in, not the deleted one. */
export const Route = createFileRoute("/api/businesses/$businessId/restore")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "business.restore", { businessId: params.businessId }),
    }),
  },
});
