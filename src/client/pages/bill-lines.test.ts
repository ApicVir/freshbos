import { describe, expect, it } from "vite-plus/test";
import { billLinesBody, billLinesFromRaw, billTotalsMinor, blankBillLine } from "./bill-lines";

const taxes = [
  { name: "GST", percent: "5" },
  { name: "PST", percent: "7" },
];
const line = (patch: object) => ({ ...blankBillLine(), ...patch });

describe("bill form lines", () => {
  it("totals each line's amount and its tax at the tax's rate, or as typed", () => {
    const lines = [
      line({ category: "Supplies", amount: "100", taxName: "GST" }),
      line({ category: "Travel", amount: "50", taxName: "PST", taxAmount: "3.33" }),
      line({ amount: "10.10" }),
    ];
    expect(billTotalsMinor(lines, taxes)).toEqual({ subtotal: 16010, tax: 833, total: 16843 });
  });

  it("sends the lines the API takes and leaves blank rows out", () => {
    expect(
      billLinesBody([
        line({ category: " Supplies ", amount: "100", taxName: "GST" }),
        line({}),
        line({ description: "Courier", amount: "", taxAmount: "2" }),
      ]),
    ).toEqual([
      { category: "Supplies", description: null, amount: "100", taxName: "GST" },
      { category: null, description: "Courier", amount: "0", taxAmount: "2" },
    ]);
  });

  it("reads a saved bill's lines, keeping a tax at its rate automatic", () => {
    const lines = billLinesFromRaw(
      {
        lines: [
          {
            category: "Supplies",
            description: "Paper",
            amount: { amount: "100.00", code: "CAD" },
            tax_name1: "GST",
            tax_amount1: { amount: "5.00", code: "CAD" },
          },
          {
            category: "Travel",
            amount: { amount: "20.00", code: "CAD" },
            tax_name1: "GST",
            tax_amount1: { amount: "1.50", code: "CAD" },
          },
        ],
      },
      "126.50",
      taxes,
    );
    expect(lines.map(({ key: _key, ...l }) => l)).toEqual([
      {
        category: "Supplies",
        description: "Paper",
        amount: "100.00",
        taxName: "GST",
        taxAmount: "",
      },
      { category: "Travel", description: "", amount: "20.00", taxName: "GST", taxAmount: "1.50" },
    ]);
  });

  it("gives a bill with no lines one line for its total", () => {
    const [only] = billLinesFromRaw({ category: "Supplies" }, "42.00", taxes);
    expect(only).toMatchObject({ category: "Supplies", amount: "42.00", taxAmount: "" });
  });
});
