import { describe, expect, it } from "vite-plus/test";
import {
  apiLineFromPaper,
  badDebtLine,
  draftsToMarkSent,
  exportPresetRange,
  filterExport,
  hasAutomaticReminders,
  invoiceHasBilledWork,
  invoiceProjectChoices,
  invoicesForExport,
  isDraftInvoice,
  invoicesPrintUrl,
  markSentMessage,
  remindersToTurnOn,
  sharedClient,
} from "./invoice-list";
import { computeDocumentTotals } from "./totals";

describe("bulk Mark as Sent", () => {
  it("acts only on drafts and counts the rest as skipped", () => {
    const rows = [
      { sourceId: "1", status: "draft" },
      { sourceId: "2", status: "viewed" },
      { sourceId: "3", status: "paid" },
      { sourceId: "4", status: "overdue" },
      { sourceId: "5", status: null, rawJson: { v3_status: "draft" } },
      { sourceId: "6", status: "draft", visibilityState: 2 },
    ];
    const { drafts, skipped } = draftsToMarkSent(rows);
    expect(drafts.map((r) => r.sourceId)).toEqual(["1", "5"]);
    expect(skipped).toBe(4);
    expect(isDraftInvoice({ status: "sent" })).toBe(false);
  });

  it("says how many were skipped", () => {
    expect(markSentMessage(2, 0)).toBe("Marked 2 draft invoice(s) as sent");
    expect(markSentMessage(2, 3)).toBe(
      "Marked 2 draft invoice(s) as sent; skipped 3 that weren't active drafts",
    );
  });
});

describe("Export Invoices", () => {
  it("includes archived invoices, marked as archived, and leaves deleted ones out", () => {
    const a = { id: "a", visibilityState: 0, createDate: "2026-01-02" };
    const b = { id: "b", visibilityState: 2, createDate: "2026-03-01" };
    const deleted = { id: "c", visibilityState: 1, createDate: "2026-02-01" };
    const out = invoicesForExport([a], [b, deleted]);
    expect(out.map((r) => [r.invoice.id, r.archived])).toEqual([
      ["b", true],
      ["a", false],
    ]);
  });
});

describe("Assign to Project", () => {
  const projects = [
    { sourceId: "p1", clientSourceId: "c1" },
    { sourceId: "p2", clientSourceId: "c2" },
    { sourceId: "p3", rawJson: { client_id: "c1" } },
  ];

  it("offers only the invoice's client's projects", () => {
    expect(invoiceProjectChoices(projects, "c1").map((p) => p.sourceId)).toEqual(["p1", "p3"]);
  });

  it("keeps the project already linked listed", () => {
    expect(invoiceProjectChoices(projects, "c1", "p2").map((p) => p.sourceId)).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
  });

  it("knows when the invoice bills time or expenses", () => {
    expect(invoiceHasBilledWork([{ name: "Work" }])).toBe(false);
    expect(invoiceHasBilledWork([{ modern_time_entries: ["12"] }])).toBe(true);
    expect(invoiceHasBilledWork([{ expenseid: 7 }])).toBe(true);
    expect(invoiceHasBilledWork([{ expenseid: 0 }])).toBe(false);
  });
});

describe("Mark as Bad Debt", () => {
  const totalWith = (lines: any[], line: any, discountPercent = 0) =>
    computeDocumentTotals([...lines, line], { discountPercent }).total;

  it("writes off the unpaid amount with an untaxed line", () => {
    const lines = [{ name: "Work", qty: 1, rate: 250 }];
    const line = badDebtLine(lines, { paid: 0 })!;
    expect(line).toMatchObject({ name: "Bad Debt", qty: 1, rate: -250 });
    expect(totalWith(lines, line)).toBe(0);
  });

  it("uses the same tax as the other lines, so the amount due lands on 0", () => {
    // 3 × 33.33 = 99.99 + 13% HST (13.00) = 112.99; 40.00 paid leaves 72.99 to write off.
    const lines = [{ name: "Work", qty: 3, rate: 33.33, taxName1: "HST", taxPercent1: 13 }];
    const line = badDebtLine(lines, { paid: 40 })!;
    expect(line).toMatchObject({ taxName1: "HST", taxPercent1: 13 });
    expect(line.rate).toBeLessThan(0);
    expect(totalWith(lines, line)).toBe(40);
  });

  it("works through a percentage discount", () => {
    const lines = [{ name: "Work", qty: 1, rate: 199.99 }];
    const line = badDebtLine(lines, { paid: 0, discountPercent: 15 })!;
    expect(totalWith(lines, line, 15)).toBe(0);
  });

  it("leaves it to the editor when lines carry different taxes or the discount is fixed", () => {
    const mixed = [
      { name: "A", qty: 1, rate: 10, taxName1: "HST", taxPercent1: 13 },
      { name: "B", qty: 1, rate: 10 },
    ];
    expect(badDebtLine(mixed, { paid: 0 })).toBeNull();
    expect(
      badDebtLine([{ name: "A", qty: 1, rate: 10 }], { paid: 0, discountAmount: 5 }),
    ).toBeNull();
    expect(badDebtLine([{ name: "A", qty: 1, rate: 10 }], { paid: 10 })).toBeNull();
  });

  it("sends the existing lines with their time, expense and late fee links", () => {
    expect(
      apiLineFromPaper({
        name: "Work",
        qty: 2,
        rate: 50,
        modernTimeEntries: ["5"],
        expenseSourceId: "9",
        lateFee: true,
      }),
    ).toMatchObject({
      name: "Work",
      qty: 2,
      unitCost: 50,
      modernTimeEntries: ["5"],
      expenseSourceId: "9",
      lateFee: true,
    });
  });
});

describe("Export Invoices dialog", () => {
  it("works out FreshBooks' date ranges from today", () => {
    const today = "2026-05-14";
    expect(exportPresetRange("thisMonth", today)).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(exportPresetRange("thisYear", today)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(exportPresetRange("lastYear", today)).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(exportPresetRange("thisQuarter", today)).toEqual({
      from: "2026-04-01",
      to: "2026-06-30",
    });
    expect(exportPresetRange("lastQuarter", today)).toEqual({
      from: "2026-01-01",
      to: "2026-03-31",
    });
    // Last quarter from January is last year's fourth; February has 28 days in 2026.
    expect(exportPresetRange("lastQuarter", "2026-01-10")).toEqual({
      from: "2025-10-01",
      to: "2025-12-31",
    });
    expect(exportPresetRange("thisMonth", "2026-02-03").to).toBe("2026-02-28");
    expect(exportPresetRange("custom", today, { from: "2026-03-02", to: "2026-03-09" })).toEqual({
      from: "2026-03-02",
      to: "2026-03-09",
    });
  });

  it("keeps invoices issued in the range and in the chosen currency", () => {
    const rows = [
      { invoice: { id: 1, createDate: "2026-04-30", currencyCode: "USD" } },
      { invoice: { id: 2, createDate: "2026-05-01", currencyCode: "USD" } },
      { invoice: { id: 3, createDate: "2026-05-31", currencyCode: null } },
      { invoice: { id: 4, createDate: "2026-05-15", currencyCode: "EUR" } },
      { invoice: { id: 5, createDate: "2026-06-01", currencyCode: "USD" } },
    ];
    const kept = filterExport(rows, {
      from: "2026-05-01",
      to: "2026-05-31",
      currency: "usd",
      defaultCurrency: "USD",
    });
    expect(kept.map((r) => r.invoice.id)).toEqual([2, 3]);
  });
});

describe("Print and bulk Assign to Project", () => {
  it("prints one invoice from its own page, several on one page", () => {
    expect(invoicesPrintUrl(["7"])).toBe("/api/invoices/7/pdf?print=1");
    expect(invoicesPrintUrl(["7", "8"])).toBe("/api/invoices/print?ids=7,8&print=1");
  });

  it("assigns only one client's invoices at once", () => {
    expect(sharedClient([{ clientSourceId: "c1" }, { clientSourceId: "c1" }])).toBe("c1");
    expect(sharedClient([{ clientSourceId: "c1" }, { clientSourceId: "c2" }])).toBeNull();
    expect(sharedClient([{ clientSourceId: null }])).toBeNull();
  });
});

describe("Send Reminder offers automatic reminders", () => {
  it("knows whether the invoice already sends them", () => {
    expect(hasAutomaticReminders({ lateRemindersJson: null })).toBe(false);
    expect(
      hasAutomaticReminders({ lateRemindersJson: [{ enabled: false, delay: 1, when: "after" }] }),
    ).toBe(false);
    expect(
      hasAutomaticReminders({ rawJson: { late_reminders: [{ enabled: true, delay: 1 }] } }),
    ).toBe(true);
  });

  it("uses Settings → Reminders' schedule, all turned on when none are", () => {
    const off = [
      { position: 1, enabled: false, delay: 1, when: "after" as const, body: "" },
      { position: 2, enabled: false, delay: 7, when: "after" as const, body: "" },
    ];
    expect(remindersToTurnOn(off).every((r) => r.enabled)).toBe(true);
    const some = [{ ...off[0], enabled: true }, off[1]];
    expect(remindersToTurnOn(some)).toEqual(some);
    expect(remindersToTurnOn([]).length).toBeGreaterThan(0);
  });
});
