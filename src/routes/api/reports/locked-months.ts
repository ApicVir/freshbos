import { createFileRoute } from "@tanstack/react-router";
import { KeepInput } from "../../../server/ops/locked-months";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET /api/reports/locked-months: the locked months whose figures aren't what they were when they were
 * locked, with both figures. POST keeps today's figures for them,
 * when they are still those of the `version` that GET gave.
 */
export const Route = createFileRoute("/api/reports/locked-months")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "lockedMonths.changes", {}),
      POST: async ({ request }) =>
        callDb(request, "lockedMonths.keep", await readJson(request, KeepInput)),
    }),
  },
});
