import { describe, expect, it } from "vite-plus/test";
import { defaultInvoiceDueDate } from "./invoice-terms";

describe("defaultInvoiceDueDate", () => {
  it("is 30 days after the issue date (net 30)", () => {
    expect(defaultInvoiceDueDate("2026-01-15")).toBe("2026-02-14");
    expect(defaultInvoiceDueDate("2026-12-18")).toBe("2027-01-17");
  });
});
