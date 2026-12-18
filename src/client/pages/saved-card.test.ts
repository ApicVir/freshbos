import { describe, expect, it } from "vite-plus/test";
import { failureReason } from "./saved-card";

describe("AutoPay banner", () => {
  // Was a bug: "…pay with the invoice's link.. It won't be retried automatically".
  it("doesn't double the full stop after a message that has one", () => {
    expect(
      failureReason(
        "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
      ),
    ).toBe(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link",
    );
    expect(failureReason("Your card was declined")).toBe("Your card was declined");
    expect(failureReason(null)).toBe("the payment didn't go through");
    expect(failureReason("  ")).toBe("the payment didn't go through");
  });
});
