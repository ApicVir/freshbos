import { createFileRoute } from "@tanstack/react-router";
import { attachmentOpResponse } from "../../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../../server/rpc";

/** GET /api/portal/projects/:projectSourceId/files/:fileSourceId: a file of a project the signed-in client was invited to. */
export const Route = createFileRoute("/api/portal/projects/$projectSourceId/files/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        attachmentOpResponse(
          await callOp(request, "portal.projectFile", {
            projectSourceId: params.projectSourceId,
            fileSourceId: params.fileSourceId,
          }),
        ),
    }),
  },
});
