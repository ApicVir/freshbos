import { createFileRoute } from "@tanstack/react-router";
import { SavePluginInput } from "../../../server/ops/plugins";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** PUT and DELETE /api/plugins/:id: the signed-in person's own key and settings for a plugin. */
export const Route = createFileRoute("/api/plugins/$id")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) => {
        const body = await readJson(request, SavePluginInput.omit({ id: true }));
        return callDb(request, "plugins.save", { ...body, id: params.id });
      },
      DELETE: ({ request, params }) => callDb(request, "plugins.disconnect", { id: params.id }),
    }),
  },
});
