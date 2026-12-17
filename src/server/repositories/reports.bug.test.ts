/**
 * Known bugs in report math (src/server/repositories/reports.ts), found while adding test coverage.
 * Each test states the correct behavior and is marked `it.fails` until the bug is fixed.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { type Report, runReport } from "./reports";
import { createTypedResource, executeResourceAction } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const any = (v: unknown) => v as Record<string, any>;

function setup() {
  t = createTestApp();
  t.db.insert(schema.businessSettings).values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} }).run();
  const db = t.db;
  const client = any(createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }));
  // One 100.00 invoice, no tax, issued and due in 2024.
  const inv = any(
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2024-03-01",
      dueDate: "2024-03-31",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    }),
  );
  return { db, client, inv };
}

const card = (r: Report, label: string) => Number(r.summaryCards?.find((c) => c.label === label)?.value);
const cyeOf = (r: Report) => Number(r.rows.find((x) => x.label === "Current Year Earnings")?.cells[0]);

describe("profit and loss vs the ledger", () => {
  // BUG (medium): the P&L never reads other_incomes, but the ledger books them as income (ledger.ts
  // "Other income: Dr Cash / Cr Other Income"). Net profit on the P&L is lower than Current Year Earnings
  // on the balance sheet by the other income. (reports.ts `case "profit-loss"`, ~line 557.)
  it.fails("includes other income", () => {
    const { db } = setup();
    createTypedResource(db, "otherIncomes", { amount: 25, date: "2024-05-01", sourceName: "Workshop" });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Net Profit (USD)")).toBe(125);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(125);
  });

  // BUG (medium): bills are expenses in the ledger (ledger.ts "Bills: Dr Expense / Cr AP") but the P&L
  // never reads the bills table, so net profit is overstated by every bill.
  it.fails("includes bills as expenses", () => {
    const { db } = setup();
    createTypedResource(db, "bills", { amount: 30, issueDate: "2024-05-01" });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Net Profit (USD)")).toBe(70);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(70);
  });

  // BUG (medium): credit notes reduce sales in the ledger (ledger.ts "Credit notes: Dr Sales") but the
  // accrual P&L ignores them, so income is overstated by every credit note issued.
  it.fails("subtracts credit notes from accrual income", () => {
    const { db, client } = setup();
    createTypedResource(db, "creditNotes", { clientSourceId: client.sourceId, amount: 10, date: "2024-06-01" });
    const pl = runReport(db, "profit-loss", YEAR);
    expect(card(pl, "Total Income")).toBe(90);
    expect(cyeOf(runReport(db, "balance-sheet", { asOf: "2024-12-31" }))).toBe(90);
  });
});

describe("credit applications are not cash", () => {
  // BUG (medium): applying a credit note to an invoice creates a payment with fromCredit = true. The cash
  // P&L (`case "profit-loss"`, periodPayments) and Payments Collected (`case "payments-collected"`) do not
  // skip those, so a goodwill credit shows up as cash collected / cash income. The ledger already treats it
  // correctly (Dr Client Credits, not Cash).
  it.fails("cash P&L and payments collected leave out credit-note applications", async () => {
    const { db, client, inv } = setup();
    createTypedResource(db, "creditNotes", { clientSourceId: client.sourceId, amount: 40, date: "2024-03-02" });
    const applied = any(await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {}));
    expect(applied.ok).toBe(true);
    db.update(schema.payments).set({ date: "2024-03-02" }).run();

    expect(card(runReport(db, "payments-collected", YEAR), "Total Collected")).toBe(0);
    expect(card(runReport(db, "profit-loss", { ...YEAR, method: "cash" }), "Total Income")).toBe(0);
  });
});

describe("sales tax summary", () => {
  // BUG (medium, tax filing): "Taxable Invoiced" adds up line.amount, which is the line subtotal BEFORE the
  // invoice discount (reports.ts `case "tax-summary"`, ~line 945). Tax is (correctly) charged on the
  // discounted amount, so the taxable sales a business would report are overstated.
  it.fails("reports taxable sales after the invoice discount", () => {
    const { db } = setup();
    // 200 with a 10% discount: taxable 180, VAT 18.
    createTypedResource(db, "invoices", {
      status: "sent",
      createDate: "2024-04-01",
      discountValue: 10,
      lines: [{ name: "A", qty: 2, unitCost: 100, taxName1: "VAT", taxPercent1: 10 }],
    });
    const vat = runReport(db, "tax-summary", YEAR).rows.find((r) => r.label === "VAT");
    expect(vat?.cells[2]).toBe(18);
    expect(vat?.cells[1]).toBe(180);
  });
});

describe("accounts aging as of a past date", () => {
  // BUG (medium): accounts aging is an "as of" report but uses each invoice's CURRENT outstanding balance
  // (reports.ts `case "accounts-aging"`, ~line 1884). Payments received after the as-of date make an invoice
  // disappear from (or shrink in) a past aging report, so it no longer matches Accounts Receivable on the
  // balance sheet for the same date.
  it.fails("ignores payments received after the as-of date", () => {
    const { db, inv } = setup();
    createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: 100, date: "2024-08-01" });
    const asOf = "2024-06-30";
    const aging = runReport(db, "accounts-aging", { asOf });
    const ar = runReport(db, "balance-sheet", { asOf }).rows.find((r) => /^Accounts Receivable/.test(r.label));
    expect(Number(ar?.cells[0])).toBe(100);
    expect(card(aging, "Total Outstanding")).toBe(100);
  });
});
