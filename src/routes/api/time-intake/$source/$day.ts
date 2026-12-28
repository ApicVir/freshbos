import { createFileRoute } from "@tanstack/react-router";
import { TimeIntakeInput } from "../../../../server/ops/time-intake";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** PUT /api/time-intake/:source/:day: one person's day of time from another app (docs/time-intake.md). */
export const Route = createFileRoute("/api/time-intake/$source/$day")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) => {
        const body = await readJson(request, TimeIntakeInput.pick({ entries: true }));
        return callDb(request, "timeIntake.putDay", {
          source: params.source,
          day: params.day,
          entries: body.entries,
        });
      },
    }),
  },
});
