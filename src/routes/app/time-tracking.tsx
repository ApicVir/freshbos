import { createFileRoute } from "@tanstack/react-router";
import { TimeTrackingPage } from "../../client/pages/time-tracking";

/** `?client=<id>`: "Log Time" from a client page opens a new entry for that client. */
export type TimeTrackingSearch = { client?: string };

export const Route = createFileRoute("/time-tracking")({
  staticData: { module: "timeTracking" },
  validateSearch: (search: Record<string, unknown>): TimeTrackingSearch => {
    const client = typeof search.client === "string" ? search.client.trim().slice(0, 100) : "";
    return client ? { client } : {};
  },
  component: TimeTrackingPage,
});
