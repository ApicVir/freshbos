import { createFileRoute } from "@tanstack/react-router";
import { UpdateStepsDoneInput } from "../../../server/ops/system";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * /api/system/update (owners/admins). GET: the running version, whether a newer release is out, and
 * what is left to do by hand. POST { stepsDone: "0.8.54" }: the steps up to that release are done.
 */
export const Route = createFileRoute("/api/system/update")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "system.updateCheck"),
      POST: async ({ request }) =>
        callDb(request, "system.updateStepsDone", await readJson(request, UpdateStepsDoneInput)),
    }),
  },
});
