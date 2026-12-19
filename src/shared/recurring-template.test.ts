import { describe, expect, it } from "vite-plus/test";
import {
  amountLockedReason,
  changedAmountAndDescription,
  templateFormCurrency,
} from "./recurring-template";

describe("recurring template form (#244)", () => {
  it("sends the amount and description only when they changed", () => {
    const tpl = { amount: "900.00", description: "Retainer", linesJson: [] };
    expect(changedAmountAndDescription(tpl, { amount: "900", description: "Retainer" })).toEqual(
      {},
    );
    expect(changedAmountAndDescription(tpl, { amount: "950", description: "Retainer" })).toEqual({
      amount: "950.00",
    });
    expect(changedAmountAndDescription(tpl, { amount: "900.00", description: "Support" })).toEqual({
      description: "Support",
    });
    expect(changedAmountAndDescription(null, { amount: "5", description: "New" })).toEqual({
      amount: "5.00",
      description: "New",
    });
  });

  it("rounds the amount exactly, half up, never through a float's toFixed", () => {
    // (55.555).toFixed(2) is "55.55"; the form refuses 3 decimals, and this rounds the same as the server.
    expect(changedAmountAndDescription(null, { amount: "55.555", description: "" }).amount).toBe(
      "55.56",
    );
    expect(changedAmountAndDescription(null, { amount: "1.005", description: "" }).amount).toBe(
      "1.01",
    );
  });

  it("locks the amount for templates with several lines, a tax or a discount", () => {
    const line = { name: "Hosting", qty: 1, unitCost: 100, taxRate1: 0 };
    expect(amountLockedReason(null)).toBeNull();
    expect(amountLockedReason({ linesJson: [line] })).toBeNull();
    expect(amountLockedReason({ linesJson: [line, line] })).toMatch(/several lines/);
    expect(amountLockedReason({ linesJson: [{ ...line, taxRate1: 5 }] })).toMatch(/taxed/);
    // FreshBooks-imported lines carry the tax percent in taxAmount1.
    expect(amountLockedReason({ linesJson: [{ name: "x", taxAmount1: "13" }] })).toMatch(/taxed/);
    expect(amountLockedReason({ linesJson: [line], discountValue: "10" })).toMatch(/discount/);
    expect(amountLockedReason({ linesJson: [line], discountTotal: "100.00" })).toMatch(/discount/);
  });
});

describe("recurring template form currency (#244)", () => {
  it("follows the client until the user picks one", () => {
    const base = { fallback: "USD" };
    // New template opened from a client's page, or with a client picked.
    expect(templateFormCurrency({ ...base, clientSourceId: "", clientCurrency: null })).toBe("USD");
    expect(templateFormCurrency({ ...base, clientSourceId: "7", clientCurrency: "EUR" })).toBe(
      "EUR",
    );
    // The user's pick wins.
    expect(
      templateFormCurrency({ ...base, clientSourceId: "7", clientCurrency: "EUR", chosen: "CAD" }),
    ).toBe("CAD");
    // An existing template keeps its currency while it keeps its client...
    const initial = { clientSourceId: "7", currencyCode: "GBP" };
    expect(
      templateFormCurrency({ ...base, initial, clientSourceId: "7", clientCurrency: "EUR" }),
    ).toBe("GBP");
    // ...and follows a newly picked client.
    expect(
      templateFormCurrency({ ...base, initial, clientSourceId: "8", clientCurrency: "EUR" }),
    ).toBe("EUR");
  });
});
