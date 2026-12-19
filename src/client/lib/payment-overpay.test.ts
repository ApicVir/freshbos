import { describe, expect, it } from "vite-plus/test";
import { overpaymentCents } from "./payment-overpay";

describe("overpaymentCents (#360)", () => {
  it("counts what a new payment pays past the balance", () => {
    expect(
      overpaymentCents({
        amount: "1200.00",
        invoiceSourceId: "i1",
        invoiceOutstanding: "1000.00",
        editing: null,
      }),
    ).toEqual({ owedCents: 100000, extraCents: 20000 });
    expect(
      overpaymentCents({
        amount: "400",
        invoiceSourceId: "i1",
        invoiceOutstanding: "1000",
        editing: null,
      }).extraCents,
    ).toBe(0);
  });

  it("asks when a payment is edited upward past what the invoice owed", () => {
    // The issue's case: a $1,000 payment paid a $1,000 invoice in full; edited to $1,200.
    const edit = (amount: string) =>
      overpaymentCents({
        amount,
        invoiceSourceId: "i1",
        invoiceOutstanding: "0.00",
        editing: { invoiceSourceId: "i1", amount: "1000.00" },
      });
    expect(edit("1200.00")).toEqual({ owedCents: 100000, extraCents: 20000 });
    expect(edit("1000.00").extraCents).toBe(0);
    expect(edit("800.00").extraCents).toBe(0);
  });

  it("doesn't count the old amount when the edit moves the payment to another invoice", () => {
    expect(
      overpaymentCents({
        amount: "600",
        invoiceSourceId: "i2",
        invoiceOutstanding: "500",
        editing: { invoiceSourceId: "i1", amount: "600" },
      }).extraCents,
    ).toBe(10000);
  });
});
