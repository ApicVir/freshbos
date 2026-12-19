// New Expense from a client's page (#227, #242): the expense is billable to that client, so the
// client field shows and is saved.
import { describe, expect, it } from "vite-plus/test";
import { expenseProblem, expenseValuesToPayload, newExpenseValues } from "./forms";

describe("new expense values", () => {
  it("are billable to the client when opened from a client's page", () => {
    const v = newExpenseValues("2026-12-18", "c-1");
    expect(v.billable).toBe(true);
    expect(v.clientSourceId).toBe("c-1");
  });

  it("start without a client otherwise", () => {
    const v = newExpenseValues("2026-12-18", null);
    expect(v.clientSourceId).toBe("");
    expect(v.billable).toBe(false);
  });
});

describe("expense form body (#276)", () => {
  it("keeps the client and project of a non-billable expense or recurring template", () => {
    const v = {
      ...newExpenseValues("2026-12-18", null),
      amount: "10",
      clientSourceId: "c-1",
      projectSourceId: "p-1",
    };
    const body = expenseValuesToPayload(v);
    expect(body.billable).toBe(false);
    expect(body.clientSourceId).toBe("c-1");
    expect(body.projectSourceId).toBe("p-1");
  });
});

describe("expense form amount (#276)", () => {
  it("allows a $0 grand total only when editing a saved expense (a full refund)", () => {
    const v = {
      ...newExpenseValues("2026-12-18", null),
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      amount: "0",
    };
    expect(expenseProblem(v)).toMatch(/greater than zero/);
    expect(expenseProblem(v, true)).toBeNull();
  });
});

describe("new expense amount entry (#315)", () => {
  it("starts from the receipt's grand total, like the quick panel and FreshBooks", () => {
    const v = {
      ...newExpenseValues("2026-12-18", null),
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      amount: "105.00",
      taxes: [{ id: "t1", name: "GST", percent: "5", amount: "5.00" }],
    };
    expect(v.amountIncludesTax).toBe(true);
    expect(expenseValuesToPayload(v).amount).toBe("105.00");
  });

  it("starts pre-tax when the business enters expenses before tax", () => {
    expect(newExpenseValues("2026-12-18", null, false).amountIncludesTax).toBe(false);
  });
});
