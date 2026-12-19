// Mark as Bill Payment (#303): which bills the picker offers.
import { describe, expect, it } from "vite-plus/test";
import type { GenericRow } from "../lib/api";
import { billsToPay } from "./expense-bill-payment";

const bill = (over: Record<string, unknown>) =>
  ({
    sourceId: "b1",
    vendorSourceId: "v1",
    billNumber: "B-1",
    issueDate: "2026-11-02",
    status: "unpaid",
    currencyCode: "CAD",
    amount: "100.00",
    outstandingAmount: "100.00",
    ...over,
  }) as unknown as GenericRow;

describe("billsToPay", () => {
  it("offers open bills in the expenses' currency, their vendor first", () => {
    const names = new Map([
      ["v1", "Paper Co"],
      ["v2", "Example Supplier"],
    ]);
    const out = billsToPay(
      [
        bill({ sourceId: "a" }),
        bill({ sourceId: "b", vendorSourceId: "v2" }),
        bill({ sourceId: "draft", status: "draft" }),
        bill({ sourceId: "paid", status: "paid", outstandingAmount: "0.00" }),
        bill({ sourceId: "usd", currencyCode: "USD" }),
        bill({ sourceId: "gone", visibilityState: 1 }),
      ],
      names,
      "CAD",
      "Example Supplier",
    );
    expect(out.map((b) => b.id)).toEqual(["b", "a"]);
    expect(out[0].sameVendor).toBe(true);
  });
});
