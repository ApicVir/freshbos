import { createFileRoute } from "@tanstack/react-router";
import { ExportReceiptsInput } from "../../../server/ops/domain-expenses";
import { zipOpResponse } from "../../../server/ops/public-http";
import { apiHandlers, callOp, readJson } from "../../../server/rpc";

/**
 * POST /api/expenses/receipts-export { start, end, currency, includeArchived }: the receipts of the
 * expenses in that range as one ZIP (Expenses → More Actions → Export Expense Receipts). The files
 * are read in the Durable Object and zipped here in the Worker.
 */
export const Route = createFileRoute("/api/expenses/receipts-export")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        zipOpResponse(
          await callOp(
            request,
            "expenses.exportReceipts",
            await readJson(request, ExportReceiptsInput),
          ),
        ),
    }),
  },
});
