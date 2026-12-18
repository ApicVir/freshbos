import { describe, expect, it } from "vite-plus/test";
import { computeDocumentMath, documentLineBasesMinor } from "./document-math";

describe("documentLineBasesMinor", () => {
  it("gives each line the base the document charged its tax on (#173)", () => {
    // Two $10.05 lines, 10% off: the document spreads the $2.01 discount as 100 + 101 cents.
    const doc = computeDocumentMath(
      [
        { qty: 1, unitCost: 10.05, taxRate1: 5 },
        { qty: 1, unitCost: 10.05, taxRate1: 5 },
      ],
      { discountPercent: 10 },
    );
    const preTax = doc.totalMinor - doc.taxMinor;
    const bases = documentLineBasesMinor(
      doc.lineMinor.map((amountMinor) => ({ amountMinor })),
      preTax,
    );
    expect(bases).toEqual(doc.lineBaseMinor);
    expect(bases.reduce((a, b) => a + b, 0)).toBe(1809);
  });

  it("leaves a line that isn't discountable (a late fee) at its amount", () => {
    const doc = computeDocumentMath(
      [
        { qty: 1, unitCost: 10.05 },
        { qty: 1, unitCost: 10.05 },
        { qty: 1, unitCost: 3.33, discountable: false },
      ],
      { discountPercent: 10 },
    );
    const bases = documentLineBasesMinor(
      [{ amountMinor: 1005 }, { amountMinor: 1005 }, { amountMinor: 333, discountable: false }],
      doc.totalMinor - doc.taxMinor,
    );
    expect(bases).toEqual(doc.lineBaseMinor);
    expect(bases[2]).toBe(333);
  });

  it("keeps the line amounts when the pre-tax amount isn't the lines less a discount", () => {
    expect(documentLineBasesMinor([{ amountMinor: 500 }, { amountMinor: 500 }], 1000)).toEqual([
      500, 500,
    ]);
    expect(documentLineBasesMinor([{ amountMinor: 500 }, { amountMinor: 500 }], 1001)).toEqual([
      500, 500,
    ]);
  });
});
