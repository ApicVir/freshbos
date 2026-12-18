import { describe, expect, it } from "vite-plus/test";
import { queriesChangedByCharge } from "./charge-card-modal";

describe("Charge Card", () => {
  it("refreshes the open invoice, not only the lists, after a charge", () => {
    const keys = queriesChangedByCharge("inv-1");
    // The invoice page reads ["resource", "invoices", id] (useResource in src/client/lib/api.ts).
    expect(keys).toContainEqual(["resource", "invoices", "inv-1"]);
    expect(keys).toContainEqual(["resources", "invoices"]);
    expect(keys).toContainEqual(["resources", "payments"]);
  });
});
