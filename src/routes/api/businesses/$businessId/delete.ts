import { createFileRoute } from "@tanstack/react-router";
import { BUSINESS_HEADER } from "../../../../server/business-id";
import { DeleteBusinessInput } from "../../../../server/ops/business";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/businesses/:businessId/delete: runs in that business's own Durable Object. */
export const Route = createFileRoute("/api/businesses/$businessId/delete")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request: original, params }) => {
        const input = await readJson(original, DeleteBusinessInput);
        const headers = new Headers(original.headers);
        headers.set(BUSINESS_HEADER, params.businessId);
        const request = new Request(original.url, { method: "POST", headers });
        return callDb(request, "business.delete", input);
      },
    }),
  },
});
