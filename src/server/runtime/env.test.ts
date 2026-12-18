import { describe, expect, it } from "vite-plus/test";
import { loadRuntimeConfig } from "./env";
import type { WorkerEnv } from "./env";

const load = (vars: Record<string, string>) => loadRuntimeConfig(vars as unknown as WorkerEnv);

describe("STRIPE_PUBLISHABLE_KEY", () => {
  it("is null when unset or blank", () => {
    expect(load({}).runtimeEnv.stripePublishableKey).toBeNull();
    expect(load({ STRIPE_PUBLISHABLE_KEY: "  " }).runtimeEnv.stripePublishableKey).toBeNull();
  });

  it("accepts live and test publishable keys, trimmed", () => {
    expect(
      load({ STRIPE_PUBLISHABLE_KEY: " pk_test_abc123 " }).runtimeEnv.stripePublishableKey,
    ).toBe("pk_test_abc123");
    expect(load({ STRIPE_PUBLISHABLE_KEY: "pk_live_XYZ789" }).runtimeEnv.stripePublishableKey).toBe(
      "pk_live_XYZ789",
    );
  });

  it("rejects anything that isn't a publishable key, with a clear message", () => {
    for (const bad of ["sk_test_abc123", "pk_abc", "pk_test_", "pk_test_abc-123"]) {
      expect(() => load({ STRIPE_PUBLISHABLE_KEY: bad })).toThrow(
        /STRIPE_PUBLISHABLE_KEY must be a Stripe publishable key that starts with pk_live_ or pk_test_/,
      );
    }
  });
});
