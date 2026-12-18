import { createFileRoute } from "@tanstack/react-router";
import { documentResponse, query, queryFlag } from "../../../server/ops/domain-http";
import { apiHandlers, callOp } from "../../../server/rpc";

/** GET /api/invoices/print?ids=1,2,3: up to 50 invoices on one printable page (?print=1 opens the print dialog). */
export const Route = createFileRoute("/api/invoices/print")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) =>
        documentResponse(
          await callOp(request, "documents.invoicesPrint", {
            sourceIds: (query(request, "ids") ?? "")
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean),
            print: queryFlag(request, "print"),
          }),
        ),
    }),
  },
});
