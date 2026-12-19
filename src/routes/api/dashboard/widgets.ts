import { createFileRoute } from "@tanstack/react-router";
import { queryValue } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/dashboard/widgets?outstandingCurrency=&spendingCurrency=&spendingPeriod=: the dashboard
 * page's currencies, years, Outstanding Invoices and Spending (src/server/ops/domain-dashboard-widgets.ts).
 */
export const Route = createFileRoute("/api/dashboard/widgets")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "dashboard.widgets", {
          outstandingCurrency: queryValue(request, "outstandingCurrency"),
          spendingCurrency: queryValue(request, "spendingCurrency"),
          spendingPeriod: queryValue(request, "spendingPeriod"),
        }),
    }),
  },
});
