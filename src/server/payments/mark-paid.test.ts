import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ApiError } from "../../client/lib/api";
import { markInvoicePaid } from "../../client/lib/mark-paid";
import * as schema from "../../db/schema";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "jane@example.com",
    })
  ).json.data;
  const invoice = async () =>
    (
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2099-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
      })
    ).json.data;
  const stripePays = async (invoiceSourceId: string, cents: number) => {
    const event = {
      id: `evt_${invoiceSourceId}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_${invoiceSourceId}`,
          payment_status: "paid",
          amount_total: cents,
          currency: "usd",
          payment_intent: `pi_${invoiceSourceId}`,
          metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceSourceId },
        },
      },
    };
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    const res = await t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  // The app's apiSend, over the test app's routes.
  const send = async (path: string, method: string, body: unknown) => {
    const res = await t.request(method, path, body);
    if (res.status >= 300) throw new ApiError(res.status, String(res.json.error), res.json, path);
    return res.json;
  };
  const paymentsOf = (invoiceSourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .all()
      .filter((p) => p.visibilityState === 0);
  const credits = () => t.db.select().from(schema.creditNotes).all();
  return { t, invoice, stripePays, send, paymentsOf, credits };
}

describe("bulk Mark as Paid (#360)", () => {
  it("records what the invoice owes now when an online payment came in after the list loaded", async () => {
    const s = await setup();
    const inv = await s.invoice();
    const listed = { ...inv }; // the invoice list's row: $1,000 outstanding
    expect(Number(listed.outstanding)).toBe(1000);
    await s.stripePays(inv.sourceId, 40000); // $400 online, after the list loaded

    const fields = { date: "2027-01-05", type: "Check", note: "Marked as paid" };
    expect(await markInvoicePaid(s.send, listed, fields)).toEqual({
      status: "paid",
      amount: "600.00",
    });
    expect(s.paymentsOf(inv.sourceId).map((p) => p.amount)).toEqual(["400.00", "600.00"]);
    expect(s.credits()).toEqual([]); // no Overpayment credit
    const after = (await s.t.request("GET", `/api/resources/invoices/${inv.sourceId}`)).json.data;
    expect(Number(after.outstanding)).toBe(0);
  });

  it("skips an invoice paid in full since the list loaded", async () => {
    const s = await setup();
    const inv = await s.invoice();
    await s.stripePays(inv.sourceId, 100000);
    const fields = { date: "2027-01-05", type: "Check", note: "Marked as paid" };
    expect(await markInvoicePaid(s.send, inv, fields)).toEqual({ status: "already_paid" });
    expect(s.paymentsOf(inv.sourceId)).toHaveLength(1);
    expect(s.credits()).toEqual([]);
  });

  it("refuses a payment whose expected balance is stale, with the current one", async () => {
    const s = await setup();
    const inv = await s.invoice();
    await s.stripePays(inv.sourceId, 40000);
    const res = await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: "1000.00",
      expectedOutstanding: "1000.00",
      date: "2027-01-05",
    });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "balance_changed", outstanding: "600.00" });
    expect(s.paymentsOf(inv.sourceId)).toHaveLength(1);
  });
});
