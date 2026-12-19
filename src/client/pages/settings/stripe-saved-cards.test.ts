/** #657: a Stripe customer no client matched can still be linked, to a client picked by hand. */
import { describe, expect, it } from "vite-plus/test";
import { linkable } from "./stripe-saved-cards";

const row = (over: Record<string, unknown>) =>
  ({
    customerId: "cus_1",
    name: "Acme Inc.",
    email: "ap@acme.example.com",
    currency: null,
    method: {
      paymentMethodId: "pm_1",
      label: "Visa ending 4242",
      expired: false,
      methodType: "card",
    },
    otherMethods: 0,
    matchedBy: null,
    candidates: [],
    status: "no_client",
    currentMethod: null,
    ...over,
  }) as Parameters<typeof linkable>[0];

describe("linkable", () => {
  it("lets an unmatched customer with a card be linked to a picked client", () => {
    expect(linkable(row({}))).toBe(true);
  });
  it("not without a card, or when it's already saved", () => {
    expect(linkable(row({ method: null, status: "no_method" }))).toBe(false);
    expect(linkable(row({ status: "linked_elsewhere" }))).toBe(false);
    expect(linkable(row({ status: "linked" }))).toBe(false);
  });
  it("matched, ambiguous and expired rows stay linkable", () => {
    const client = { sourceId: "101", name: "Acme Inc.", currency: "USD" };
    expect(linkable(row({ status: "ready", candidates: [client] }))).toBe(true);
    expect(linkable(row({ status: "ambiguous", candidates: [client, client] }))).toBe(true);
    expect(linkable(row({ status: "expired", candidates: [client] }))).toBe(true);
  });
});
