import { describe, expect, it } from "vite-plus/test";
import { defaultChargeChoice, queriesChangedByCharge, savedMethodText } from "./charge-card-modal";

describe("Charge Card", () => {
  it("refreshes the open invoice, not only the lists, after a charge", () => {
    const keys = queriesChangedByCharge("inv-1");
    // The invoice page reads ["resource", "invoices", id] (useResource in src/client/lib/api.ts).
    expect(keys).toContainEqual(["resource", "invoices", "inv-1"]);
    expect(keys).toContainEqual(["resources", "invoices"]);
    expect(keys).toContainEqual(["resources", "payments"]);
  });
});

describe("Charge Card with a saved method", () => {
  const base = {
    available: true,
    reason: null,
    publishableKey: "pk_test_x",
    outstanding: "100.00",
    currencyCode: "USD",
    canSaveCard: true,
  };
  const visa = {
    kind: "card" as const,
    brand: "visa",
    last4: "4242",
    expMonth: 3,
    expYear: 2030,
    label: "Visa ending 4242",
    expired: false,
  };

  it("opens on the card on file, and on a new card when there's none or it can't be charged", () => {
    expect(defaultChargeChoice({ ...base, savedMethod: visa })).toBe("saved");
    expect(defaultChargeChoice({ ...base, savedMethod: null })).toBe("new");
    expect(defaultChargeChoice({ ...base, savedMethod: { ...visa, expired: true } })).toBe("new");
    expect(
      defaultChargeChoice({
        ...base,
        savedMethod: visa,
        pendingCharge: { card: "Visa ending 4242", method: "card" },
      }),
    ).toBe("new");
  });

  it("names the card with its expiry, and a bank account by its label", () => {
    expect(savedMethodText(visa)).toBe("Visa ending 4242 · expires 03/2030");
    expect(savedMethodText({ ...visa, expired: true })).toBe("Visa ending 4242 · expired 03/2030");
    expect(
      savedMethodText({
        ...visa,
        kind: "bank",
        brand: "bank",
        expMonth: null,
        expYear: null,
        label: "Bank account ending 6789",
      }),
    ).toBe("Bank account ending 6789");
  });
});
