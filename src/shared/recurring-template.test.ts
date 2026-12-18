import { describe, expect, it } from "vite-plus/test";
import { amountLockedReason, changedAmountAndDescription } from "./recurring-template";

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
