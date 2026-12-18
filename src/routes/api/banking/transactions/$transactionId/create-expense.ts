import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * POST /api/banking/transactions/:transactionId/create-expense: record an unmatched charge as a new
 * expense, matched to it. 409 when the transaction is already matched.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/create-expense")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.transactions.createExpense", {
          transactionId: params.transactionId,
        }),
    }),
  },
});
