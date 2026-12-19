// #352: Revenue Streams and Spending add up to the report's total, with an "Other" row for the rest.
import { describe, expect, it } from "vite-plus/test";
import { revenueStreamsOf, topWithOther } from "./dashboard-data";

describe("topWithOther", () => {
  it("keeps the top rows and puts the rest in Other, so percentages reach 100", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ name: `Cat ${i}`, amount: 10 + i }));
    const total = rows.reduce((s, r) => s + r.amount, 0);
    const out = topWithOther(rows, total, 6);
    expect(out).toHaveLength(7);
    expect(out[6]).toMatchObject({ name: "Other", amount: 21, other: true });
    expect(out.reduce((s, r) => s + r.pct, 0)).toBeCloseTo(100, 6);
  });

  it("has no Other row when everything fits", () => {
    expect(topWithOther([{ name: "A", amount: 5 }], 5, 6)).toEqual([
      { name: "A", amount: 5, pct: 100 },
    ]);
  });
});

describe("revenueStreamsOf", () => {
  it("takes percentages of the report's Total Revenue, negative clients included", () => {
    const line = (label: string, amount: number) => ({
      label,
      cells: [amount],
      kind: "line",
      clickable: true,
    });
    const report = {
      currency: "CAD",
      rows: [
        ...[700, 600, 500, 400, 300, 200].map((a, i) => line(`Client ${i}`, a)),
        line("Client minus", -50),
        { label: "Total Revenue (CAD)", cells: [2650], kind: "total" },
      ],
    };
    const { list, total } = revenueStreamsOf(report);
    expect(total).toBe(2650);
    expect(list).toHaveLength(6);
    expect(list[0].pct).toBeCloseTo((700 / 2650) * 100, 6);
    expect(list[5]).toMatchObject({ name: "Other", amount: 150, other: true });
    expect(list.reduce((s, r) => s + r.amount, 0)).toBe(2650);
  });
});
