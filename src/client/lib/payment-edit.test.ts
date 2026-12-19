import { describe, expect, it } from "vite-plus/test";
import { isNotesOnlyPayment, owedBeforePayment, paymentEditBody } from "./payment-edit";

const values = { amount: "450", date: "2026-01-15", type: "Check", notes: "Cheque #12" };

describe("editing a payment from the invoice (#360 item 9)", () => {
  it("changes every field of a payment entered by hand", () => {
    const manual = { sourceId: "p1", amount: "400.00", gateway: null };
    expect(isNotesOnlyPayment(manual)).toBe(false);
    expect(paymentEditBody(manual, values)).toEqual({
      amount: "450.00",
      date: "2026-01-15",
      type: "Check",
      note: "Cheque #12",
    });
  });

  it("changes only the notes of a Stripe or PayPal payment", () => {
    for (const gateway of ["Stripe", "PayPal"]) {
      const online = { sourceId: "p2", amount: "400.00", gateway };
      expect(isNotesOnlyPayment(online)).toBe(true);
      expect(paymentEditBody(online, values)).toEqual({ note: "Cheque #12" });
    }
    // Credit applied to the invoice isn't an online payment.
    expect(isNotesOnlyPayment({ gateway: "Stripe", fromCredit: true })).toBe(false);
  });

  it("checks an edited amount against what was owed before this payment", () => {
    // $1,000 invoice, $400 paid: $600 left, so the payment can go up to $1,000 without overpaying.
    expect(owedBeforePayment(600, { sourceId: "p1", amount: "400.00" })).toBe(1000);
    expect(owedBeforePayment(0, { sourceId: "p1", amount: "0.10" })).toBe(0.1);
  });
});
