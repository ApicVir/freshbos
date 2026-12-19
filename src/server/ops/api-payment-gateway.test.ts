/**
 * A payment recorded through the API or MCP is recorded by hand, whatever `gateway` it names
 * (#360, reported by tommyent): only Freshbos' Stripe and PayPal code records online payments.
 * Before, `gateway: "Stripe"` made a payment with no charge behind it that could never be
 * edited, deleted or refunded.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("a payment created through the API with a gateway", () => {
  it("is recorded by hand, so it can be edited and deleted", async () => {
    t = createTestApp();
    resetRateLimit("setup-ip:unknown");
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const call = opCaller(t, {});
    const client = await call("POST", "/api/resources/clients", "resources.create", {
      resource: "clients",
      body: { organization: "Globex", email: "jane@example.com" },
    });
    const inv = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        clientSourceId: client.json.data.sourceId,
        status: "sent",
        createDate: "2024-01-01",
        dueDate: "2024-01-31",
        lines: [{ name: "Work", qty: 1, unitCost: 1000 }],
      },
    });
    const invoiceSourceId = inv.json.data.sourceId as string;
    const created = await call("POST", "/api/resources/payments", "resources.create", {
      resource: "payments",
      body: {
        invoiceSourceId,
        amount: 1000,
        date: "2024-01-10",
        type: "Credit Card",
        gateway: "Stripe",
      },
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.data.sourceId as string;
    expect(created.json.data.gateway ?? null).toBeNull();

    const put = await call("PUT", `/api/resources/payments/${sourceId}`, "resources.update", {
      resource: "payments",
      sourceId,
      body: { amount: 900 },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data.amount).toBe("900.00");

    const del = await call("DELETE", `/api/resources/payments/${sourceId}`, "resources.delete", {
      resource: "payments",
      sourceId,
    });
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    const after = await call("GET", `/api/resources/invoices/${invoiceSourceId}`, "resources.get", {
      resource: "invoices",
      sourceId: invoiceSourceId,
    });
    expect(after.json.data.outstanding).toBe("1000.00");
  });
});
