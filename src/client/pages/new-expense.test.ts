// New Expense from a client's page (#227, #242): the expense is billable to that client, so the
// client field shows and is saved.
import { describe, expect, it } from "vite-plus/test";
import { newExpenseValues } from "./forms";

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
