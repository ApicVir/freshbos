import { describe, expect, it } from "vite-plus/test";
import type { InvoiceRow } from "../../lib/api";
import { computeClientBalances, sumCents } from "./clients";

const inv = (over: Partial<InvoiceRow>): InvoiceRow =>
  ({
    sourceId: "1",
    clientSourceId: "c1",
    currencyCode: "USD",
    status: "sent",
    amount: "100.00",
    outstanding: "100.00",
    dueDate: "2026-01-01",
    visibilityState: 0,
    ...over,
  }) as InvoiceRow;

describe("computeClientBalances", () => {
  it("counts archived unpaid invoices as owed and billed, like the dashboard", () => {
    const balances = computeClientBalances(
      [
        inv({ sourceId: "1" }),
        inv({ sourceId: "2", amount: "488.25", outstanding: "390.60", visibilityState: 2 }),
        // Deleted invoices and archived drafts don't count.
        inv({ sourceId: "3", visibilityState: 1 }),
        inv({ sourceId: "4", status: "draft", visibilityState: 2 }),
        inv({ sourceId: "5", status: "draft", amount: "20.00", outstanding: "20.00" }),
      ],
      [],
      "2026-12-18",
      () => "USD",
    );
    const b = balances.get("c1");
    expect(sumCents(b?.outstanding, "USD")).toBe(49060);
    expect(sumCents(b?.overdue, "USD")).toBe(49060);
    expect(sumCents(b?.billed, "USD")).toBe(58825);
    expect(sumCents(b?.draft, "USD")).toBe(2000);
  });
});
