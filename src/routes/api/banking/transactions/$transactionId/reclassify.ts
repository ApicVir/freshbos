import { createFileRoute } from "@tanstack/react-router";
import { ReclassifyBody } from "../../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * POST /api/banking/transactions/:transactionId/reclassify: another category, a split, a transfer,
 * owner's equity or a loan for a bank line, also in a completed reconciliation (#1523).
 * { type: "category", categorySourceId } | { type: "split", parts: [{ categorySourceId, amount }] }
 * | { type: "transfer", counterpartSourceId? } | { type: "owner_equity" } | { type: "loan" }
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/reclassify")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "banking.transactions.reclassify", {
          transactionId: params.transactionId,
          body: await readJson(request, ReclassifyBody),
        }),
    }),
  },
});
