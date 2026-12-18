import { describe, expect, it } from "vite-plus/test";
import {
  billLineAmountMinor,
  billLinesBody,
  billLinesFromRaw,
  billTotalsMinor,
  blankBillLine,
} from "./bill-lines";

const taxes = [
  { name: "GST", percent: "5" },
  { name: "PST", percent: "7" },
];
const line = (patch: object) => ({ ...blankBillLine(), ...patch });

describe("bill form lines", () => {
  it("works out each line as rate × qty, with qty 1 when blank", () => {
    expect(billLineAmountMinor(line({ rate: "12.50", quantity: "3" }))).toBe(3750);
    expect(billLineAmountMinor(line({ rate: "0.333", quantity: "10" }))).toBe(333);
    expect(billLineAmountMinor(line({ rate: "40", quantity: "" }))).toBe(4000);
    expect(billLineAmountMinor(line({ rate: "abc" }))).toBe(0);
  });

  it("totals each line's amount and its tax at the tax's rate, or as typed", () => {
    const lines = [
      line({ category: "Supplies", rate: "50", quantity: "2", taxName: "GST" }),
      line({ category: "Travel", rate: "50", taxName: "PST", taxAmount: "3.33" }),
      line({ rate: "10.10" }),
    ];
    expect(billTotalsMinor(lines, taxes)).toEqual({ subtotal: 16010, tax: 833, total: 16843 });
  });

  it("sends the lines the API takes and leaves blank rows out", () => {
    expect(
      billLinesBody([
        line({ category: " Supplies ", rate: "100", quantity: "2", taxName: "GST" }),
        line({}),
        line({ description: "Courier", rate: "", quantity: "", taxAmount: "2" }),
      ]),
    ).toEqual([
      { category: "Supplies", description: null, quantity: "2", unitCost: "100", taxName: "GST" },
      { category: null, description: "Courier", quantity: "1", unitCost: "0", taxAmount: "2" },
    ]);
  });

  it("reads a saved bill's lines with their quantity and rate", () => {
    const lines = billLinesFromRaw(
      {
        lines: [
          {
            category: "Supplies",
            description: "Paper",
            quantity: "4",
            unit_cost: { amount: "25.00", code: "CAD" },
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
        rate: "25.00",
        quantity: "4",
        taxName: "GST",
        taxAmount: "",
      },
      {
        category: "Travel",
        description: "",
        rate: "20.00",
        quantity: "1",
        taxName: "GST",
        taxAmount: "1.50",
      },
    ]);
  });

  it("shows a line whose rate × qty isn't its amount as 1 × the amount", () => {
    const [only] = billLinesFromRaw(
      { lines: [{ quantity: "3", unit_cost: { amount: "10.00" }, amount: { amount: "31.00" } }] },
      "31.00",
      taxes,
    );
    expect(only).toMatchObject({ rate: "31.00", quantity: "1" });
  });

  it("gives a bill with no lines one line for its total", () => {
    const [only] = billLinesFromRaw({ category: "Supplies" }, "42.00", taxes);
    expect(only).toMatchObject({ category: "Supplies", rate: "42.00", quantity: "1" });
  });
});
