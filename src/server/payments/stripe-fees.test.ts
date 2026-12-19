import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { onlinePaymentOrders } from "../../db/schema";
import { getStripeCheckoutConfig } from "../ops/public-shared";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  applyStripeBalanceTransaction,
  runStripeFeeStep,
  stripeFeesPendingAt,
} from "./stripe-fees";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type Bt = { id: string; currency: string; amount: number; fee: number; net: number };

/** Stripe answering PaymentIntents (with the balance transaction expanded) and balance transactions. */
function fakeStripe(intents: Record<string, Bt | null | "error">) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      calls.push(`${u.pathname}${u.search}`);
      const pi = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
      if (pi) {
        if (!(pi[1] in intents))
          return Response.json({ error: { message: "No such payment_intent" } }, { status: 404 });
        const bt = intents[pi[1]];
        if (bt === "error")
          return Response.json({ error: { message: "Stripe is down" } }, { status: 500 });
        return Response.json({
          id: pi[1],
          status: "succeeded",
          latest_charge: {
            id: "ch_1",
            balance_transaction: bt ? { object: "balance_transaction", ...bt } : null,
          },
        });
      }
      const txn = /^\/v1\/balance_transactions\/([^/]+)$/.exec(u.pathname);
      if (txn) {
        const bt = Object.values(intents).find(
          (b): b is Bt => !!b && b !== "error" && b.id === txn[1],
        );
        return bt
          ? Response.json({ object: "balance_transaction", ...bt })
          : Response.json({ error: { message: "No such" } }, { status: 404 });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return calls;
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const stripe = getStripeCheckoutConfig(t.services)!;
  expect(stripe).toBeTruthy();
  const today = new Date().toISOString().slice(0, 10);
  const addOrder = (o: {
    sourceId: string;
    chargeId: string;
    amount: string;
    currency?: string;
    fee?: string | null;
    date?: string;
    gateway?: string;
  }) =>
    t.db
      .insert(onlinePaymentOrders)
      .values({
        sourceId: o.sourceId,
        paymentSourceId: `pay-${o.sourceId}`,
        invoiceSourceId: "inv-1",
        gateway: o.gateway ?? "Stripe",
        chargeId: o.chargeId,
        transactionDate: o.date ?? today,
        status: "paid",
        amount: o.amount,
        feeAmount: o.fee ?? null,
        netAmount: o.fee ? "0.00" : null,
        currencyCode: o.currency ?? "USD",
        rawJson: { payment_intent: o.chargeId },
      })
      .run();
  const order = (sourceId: string) =>
    t.db
      .select()
      .from(onlinePaymentOrders)
      .where(eq(onlinePaymentOrders.sourceId, sourceId))
      .get()!;
  const webhook = (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  return { t, stripe, addOrder, order, webhook, today };
}

describe("Stripe processing fees (#447)", () => {
  it("fills fee and net from the PaymentIntent's balance transaction", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-cs_1", chargeId: "pi_1", amount: "100.00" });
    const calls = fakeStripe({
      pi_1: { id: "txn_1", currency: "usd", amount: 10000, fee: 320, net: 9680 },
    });
    const now = Date.now();
    expect(stripeFeesPendingAt(s.t.db, now)).toBe(now);
    expect(await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now })).toBeNull();
    expect(calls[0]).toContain("expand[]=latest_charge.balance_transaction");
    const o = s.order("stripe-cs_1");
    expect(o.feeAmount).toBe("3.20");
    expect(o.netAmount).toBe("96.80");
    expect(stripeFeesPendingAt(s.t.db, now)).toBeNull();
    // Idempotent: nothing left to look at.
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now });
    expect(calls).toHaveLength(1);
  });

  it("converts zero-decimal and three-decimal currencies", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-jpy", chargeId: "pi_jpy", amount: "5000", currency: "JPY" });
    s.addOrder({ sourceId: "stripe-kwd", chargeId: "pi_kwd", amount: "10.00", currency: "KWD" });
    fakeStripe({
      pi_jpy: { id: "txn_j", currency: "jpy", amount: 5000, fee: 180, net: 4820 },
      pi_kwd: { id: "txn_k", currency: "kwd", amount: 10000, fee: 320, net: 9680 },
    });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    expect(s.order("stripe-jpy").feeAmount).toBe("180.00");
    expect(s.order("stripe-jpy").netAmount).toBe("4820.00");
    expect(s.order("stripe-kwd").feeAmount).toBe("0.320"); // KWD keeps 3 decimals (#460)
    expect(s.order("stripe-kwd").netAmount).toBe("9.680");
  });

  it("splits one charge's fee across the invoices it paid", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-cs_p-0", chargeId: "pi_p", amount: "100.00" });
    s.addOrder({ sourceId: "stripe-cs_p-1", chargeId: "pi_p", amount: "50.00" });
    fakeStripe({ pi_p: { id: "txn_p", currency: "usd", amount: 15000, fee: 465, net: 14535 } });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    const a = s.order("stripe-cs_p-0");
    const b = s.order("stripe-cs_p-1");
    expect([a.feeAmount, b.feeAmount]).toEqual(["3.10", "1.55"]);
    expect([a.netAmount, b.netAmount]).toEqual(["96.90", "48.45"]);
  });

  it("leaves the fee empty when Stripe settled in another currency", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-eur", chargeId: "pi_eur", amount: "100.00", currency: "EUR" });
    fakeStripe({ pi_eur: { id: "txn_e", currency: "usd", amount: 10800, fee: 343, net: 10457 } });
    await runStripeFeeStep({ db: s.t.db, stripe: s.stripe });
    const o = s.order("stripe-eur");
    expect(o.feeAmount).toBeNull();
    expect((o.rawJson as any).stripe_fee).toMatchObject({ status: "other_currency", fee: 343 });
    expect(stripeFeesPendingAt(s.t.db)).toBeNull();
  });

  it("never overwrites a fee, skips old and imported orders, and retries a missing balance transaction", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-set", chargeId: "pi_set", amount: "10.00", fee: "1.00" });
    s.addOrder({ sourceId: "stripe-old", chargeId: "pi_old", amount: "10.00", date: "2020-01-01" });
    s.addOrder({ sourceId: "98765", chargeId: "pi_imported", amount: "10.00" });
    s.addOrder({ sourceId: "stripe-wait", chargeId: "pi_wait", amount: "10.00" });
    s.addOrder({ sourceId: "stripe-down", chargeId: "pi_down", amount: "10.00" });
    const calls = fakeStripe({ pi_wait: null, pi_down: "error" });
    const now = Date.now();
    const next = await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now });
    expect(calls.map((c) => c.split("?")[0]).sort()).toEqual([
      "/v1/payment_intents/pi_down",
      "/v1/payment_intents/pi_wait",
    ]);
    expect(s.order("stripe-set").feeAmount).toBe("1.00");
    expect(s.order("stripe-wait").feeAmount).toBeNull();
    // Looked at again later, not in a loop.
    expect(next).toBeGreaterThan(now);
    expect((s.order("stripe-down").rawJson as any).stripe_fee.attempts).toBe(1);
    // After the last retry it gives up.
    let at = next!;
    for (let i = 0; i < 10 && at !== null; i++)
      at = (await runStripeFeeStep({ db: s.t.db, stripe: s.stripe }, { now: at })) as number;
    expect(at).toBeNull();
    expect((s.order("stripe-wait").rawJson as any).stripe_fee.status).toBe("unavailable");
  });

  it("fills the fee from charge.updated, once", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-cs_w", chargeId: "pi_w", amount: "20.00" });
    const calls = fakeStripe({
      pi_w: { id: "txn_w", currency: "usd", amount: 2000, fee: 88, net: 1912 },
    });
    const event = {
      id: "evt_1",
      type: "charge.updated",
      data: {
        object: {
          id: "ch_w",
          object: "charge",
          payment_intent: "pi_w",
          balance_transaction: "txn_w",
        },
      },
    };
    const res = await s.webhook(event);
    expect(res.status).toBe(200);
    expect(s.order("stripe-cs_w").feeAmount).toBe("0.88");
    expect(s.order("stripe-cs_w").netAmount).toBe("19.12");
    expect(calls).toEqual(["/v1/balance_transactions/txn_w"]);
    // Again: nothing to fill, Stripe isn't asked.
    expect((await s.webhook({ ...event, id: "evt_2" })).status).toBe(200);
    expect(calls).toHaveLength(1);
    // A charge Freshbos didn't record is ignored.
    await s.webhook({
      ...event,
      id: "evt_3",
      data: { object: { id: "ch_x", payment_intent: "pi_other", balance_transaction: "txn_x" } },
    });
    expect(calls).toHaveLength(1);
  });

  it("applyStripeBalanceTransaction keeps a fee set while it was being read", async () => {
    const s = await setup();
    s.addOrder({ sourceId: "stripe-x", chargeId: "pi_x", amount: "10.00", fee: "0.50" });
    expect(
      applyStripeBalanceTransaction(s.t.db, "pi_x", {
        id: "txn_x",
        currency: "USD",
        amount: 1000,
        fee: 59,
        net: 941,
      }),
    ).toBe(0);
    expect(s.order("stripe-x").feeAmount).toBe("0.50");
  });
});
