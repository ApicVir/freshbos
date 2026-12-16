import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/files/:sourceId: the file row and its links. */
export const Route = createFileRoute("/api/files/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "files.get", { sourceId: params.sourceId }),
    }),
  },
});
