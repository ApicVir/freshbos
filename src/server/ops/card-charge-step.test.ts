// #523 and #508 follow-ups (reported by tommyent): Stripe charges KWD in steps of 0.010 and JPY,
// UGX and ISK in whole units, so the amount the page shows, the amount sent, the Stripe charge and
// the payment recorded must agree, and no fraction of a step may become a credit. Fictional data only.
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { stripeCardCharge, stripeChargeStepMinor } from "../../shared/gateway-amounts";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { cardChargeNote } from "./public";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

let ipCounter = 0;
const nextIp = () => `10.77.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
const WEBHOOK_SECRET = "whsec_step";

type Session = { params: URLSearchParams; amount_total: number; currency: string };

/** Stripe's Checkout Sessions, as far as these payments use them. */
function fakeStripe() {
  const sessions = new Map<string, Session>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const { pathname: path } = new URL(String(url));
      if ((init?.method ?? "GET") === "POST" && path === "/v1/checkout/sessions") {
        const id = `cs_${sessions.size + 1}`;
        const params = new URLSearchParams(String(init?.body));
        let total = 0;
        for (let i = 0; params.has(`line_items[${i}][price_data][unit_amount]`); i++)
          total += Number(params.get(`line_items[${i}][price_data][unit_amount]`));
        sessions.set(id, {
          params,
          amount_total: total,
          currency: String(params.get("line_items[0][price_data][currency]")),
        });
        return Response.json({ id, url: `https://checkout.stripe.com/c/${id}` });
      }
      const m = path.match(/^\/v1\/checkout\/sessions\/(cs_\d+)(\/expire)?$/);
      const s = m ? sessions.get(m[1]) : undefined;
      if (!m || !s) return Response.json({ error: { message: "Not found" } }, { status: 404 });
      return Response.json({
        id: m[1],
        status: m[2] ? "expired" : "open",
        amount_total: s.amount_total,
        currency: s.currency,
        payment_status: "unpaid",
        payment_intent: { id: `pi_${m[1]}`, status: "requires_payment_method" },
        metadata: metadataOf(s),
        url: m[2] ? null : `https://checkout.stripe.com/c/${m[1]}`,
      });
    }),
  );
  return { sessions, last: () => [...sessions.values()].at(-1)! };
}

function metadataOf(s: Session) {
  const metadata: Record<string, string> = {};
  for (const [k, v] of s.params) {
    const m = k.match(/^metadata\[(.+)\]$/);
    if (m) metadata[m[1]] = v;
  }
  return metadata;
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_step", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c1",
      organization: "Acme Inc.",
      email: "ap@acme.example.com",
      currencyCode: "KWD",
      rawJson: {},
    })
    .run();
  const stripe = fakeStripe();

  const invoice = (
    sourceId: string,
    amount: string,
    currencyCode = "KWD",
    values: Partial<typeof schema.invoices.$inferInsert> = {},
  ) => {
    t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId.toUpperCase(),
        clientSourceId: "c1",
        status: "sent",
        currencyCode,
        createDate: "2026-11-01",
        amount,
        outstanding: amount,
        paidAmount: "0",
        rawJson: {},
        ...values,
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  };

  const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  const view = async (token: string) =>
    (await call("GET", `/api/public/invoices/${token}`)).json.data;
  const pay = (token: string, body: Record<string, unknown> = {}) =>
    call("POST", `/api/public/invoices/${token}/checkout`, body);

  let events = 0;
  /** Stripe's `checkout.session.completed` for the last session: paid what it was asked for. */
  const paid = async () => {
    const s = stripe.last();
    const id = [...stripe.sessions.entries()].find(([, v]) => v === s)![0];
    const raw = JSON.stringify({
      id: `evt_${++events}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id,
          payment_status: "paid",
          amount_total: s.amount_total,
          currency: s.currency,
          payment_intent: `pi_${id}`,
          customer_details: { email: "jane@example.com", name: "Jane Doe" },
          metadata: metadataOf(s),
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
    const res = await t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
      body: raw,
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };

  const inv = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!;
  const paymentsOf = (sourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, sourceId))
      .all()
      .map((p) => p.amount);
  const credits = () => t.db.select().from(schema.creditNotes).all();
  const income = () =>
    t.db
      .select()
      .from(schema.otherIncomes)
      .all()
      .map((o) => [o.categoryName, o.amount]);
  return { t, stripe, invoice, call, view, pay, paid, inv, paymentsOf, credits, income };
}

describe("Stripe charge steps (shared)", () => {
  it("knows each currency's step and rounds a balance up, a tip taking the rounding", () => {
    expect(stripeChargeStepMinor("KWD")).toBe(10);
    expect(stripeChargeStepMinor("USD")).toBe(1);
    expect(stripeChargeStepMinor("JPY")).toBe(100);
    expect(stripeChargeStepMinor("ISK")).toBe(100);
    // A full KWD 24.695 balance is charged 24.700; 0.005 above it is card rounding.
    expect(stripeCardCharge(24_695, 0, "KWD")).toEqual({
      chargeMinor: 24_700,
      tipMinor: 0,
      roundingMinor: 5,
    });
    // 24.690 + a 1.255 tip: 25.945 → 25.950, the tip 1.260; the invoice part is untouched.
    expect(stripeCardCharge(24_690, 1_255, "KWD")).toEqual({
      chargeMinor: 25_950,
      tipMinor: 1_260,
      roundingMinor: 0,
    });
    // A balance just above a step is still settled by the charge (24.691 → 24.700, never 24.690).
    expect(stripeCardCharge(24_691, 1, "KWD").chargeMinor).toBe(24_700);
    expect(stripeCardCharge(1_234, 500, "USD")).toEqual({
      chargeMinor: 1_734,
      tipMinor: 500,
      roundingMinor: 0,
    });
  });

  it("tells the client what a card charges, and that a sub-unit balance can't be charged", () => {
    expect(cardChargeNote(24_695, "KWD")).toMatch(/steps of 0\.010.*charges 24\.700 KWD/);
    expect(cardChargeNote(24_690, "KWD")).toBeNull();
    expect(cardChargeNote(50, "ISK")).toMatch(/0\.50 ISK left.*can't be paid online/);
    expect(cardChargeNote(9_950, "ISK")).toMatch(/fraction of a unit/);
    expect(cardChargeNote(9_900, "ISK")).toBeNull();
  });
});

describe("KWD invoice payments by card (#523)", () => {
  it("records a full KWD 24.695 payment exactly: no 0.005 credit, the fils are card rounding", async () => {
    const s = await setup();
    const token = s.invoice("k1", "24.695");
    expect((await s.view(token)).paymentOptions.cardChargeNote).toMatch(/24\.700 KWD/);
    expect((await s.pay(token)).status).toBe(200);
    expect(s.stripe.last().amount_total).toBe(24_700);
    await s.paid();
    expect(s.paymentsOf("k1")).toEqual(["24.695"]);
    expect(s.inv("k1").outstanding).toBe("0.000");
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([["Card Rounding", "0.005"]]);
  });

  it("keeps a tip's rounding out of the invoice: 24.690 + 1.255 tip charges 25.950, tip 1.260", async () => {
    const s = await setup();
    writeSettingsSection(s.t.db, "payment-options", { allowTips: true });
    const token = s.invoice("k2", "24.690");
    expect((await s.pay(token, { tipAmount: "1.255" })).status).toBe(200);
    expect(s.stripe.last().amount_total).toBe(25_950);
    expect(metadataOf(s.stripe.last()).tip_amount).toBe("1.260");
    await s.paid();
    expect(s.paymentsOf("k2")).toEqual(["24.690"]);
    expect(s.inv("k2").outstanding).toBe("0.000");
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([["Tips", "1.260"]]);
  });

  it("offers the KWD 12.345 deposit as 12.350, charges it, and the 12.340 balance closes the invoice", async () => {
    const s = await setup();
    const token = s.invoice("k3", "24.690", "KWD", { rawJson: { depositPercent: 50 } });
    const before = await s.view(token);
    expect(before.paymentOptions.deposit.due).toBe("12.350");
    // The old three-decimal deposit isn't an amount Stripe can charge: refused, not rounded.
    expect((await s.pay(token, { amount: "12.345" })).status).toBe(400);
    expect((await s.pay(token, { amount: "12.350" })).status).toBe(200);
    expect(s.stripe.last().amount_total).toBe(12_350);
    await s.paid();
    expect(s.paymentsOf("k3")).toEqual(["12.350"]);
    const after = await s.view(token);
    expect(after.paymentOptions.outstanding).toBe("12.340");
    expect(after.paymentOptions.deposit?.status ?? "paid").toBe("paid");
    expect((await s.pay(token)).status).toBe(200);
    expect(s.stripe.last().amount_total).toBe(12_340);
    await s.paid();
    expect(s.inv("k3").outstanding).toBe("0.000");
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([]);
  });

  it("takes partial KWD amounts in steps of 0.010 only", async () => {
    const s = await setup();
    writeSettingsSection(s.t.db, "payment-options", { allowPartial: true });
    const token = s.invoice("k4", "24.695");
    const off = await s.pay(token, { amount: "10.005" });
    expect(off.status).toBe(400);
    expect(off.json.error).toMatch(/steps of 0\.010/);
    expect((await s.pay(token, { amount: "10.010" })).status).toBe(200);
    expect(s.stripe.last().amount_total).toBe(10_010);
    await s.paid();
    expect(s.paymentsOf("k4")).toEqual(["10.010"]);
    expect(s.inv("k4").outstanding).toBe("14.685");
    // The rest, between steps, is charged rounded up and closes exactly.
    expect((await s.pay(token)).status).toBe(200);
    expect(s.stripe.last().amount_total).toBe(14_690);
    await s.paid();
    expect(s.inv("k4").outstanding).toBe("0.000");
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([["Card Rounding", "0.005"]]);
  });

  it("charges a checkout link what its page shows: 10.555 @ 5% is 11.090, the invoice paid 11.083", async () => {
    const s = await setup();
    s.t.db
      .insert(schema.taxes)
      .values({ sourceId: "tx1", name: "VAT", amount: "5", rawJson: {} })
      .run();
    s.t.db
      .insert(schema.checkoutLinks)
      .values({
        sourceId: "cl1",
        name: "Consultation",
        amount: "10.555",
        currencyCode: "KWD",
        taxSourceId: "tx1",
        rawJson: {},
      })
      .run();
    const slug = getOrCreatePublicToken(s.t.sqlite, "checkout_link", "cl1");
    const res = await s.call("POST", `/api/public/checkout-links/${slug}/checkout`, {
      customerName: "Jane Doe",
      email: "jane@example.com",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.stripe.last().amount_total).toBe(11_090);
    await s.paid();
    const created = s.t.db.select().from(schema.invoices).all().at(-1)!;
    expect(created.amount).toBe("11.083");
    expect(created.outstanding).toBe("0.000");
    expect(s.paymentsOf(created.sourceId)).toEqual(["11.083"]);
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([["Card Rounding", "0.007"]]);
  });

  it("pays several KWD invoices from the portal: each line rounded up, each invoice closed exactly", async () => {
    const s = await setup();
    const a = s.invoice("k5", "24.695");
    const b = s.invoice("k6", "10.120");
    const cookie = `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(s.t.sqlite, "c1", "ap@acme.example.com").token)}`;
    const res = await s.call(
      "POST",
      "/api/portal/checkout",
      { invoices: [{ token: a }, { token: b }] },
      cookie,
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.stripe.last().amount_total).toBe(34_820);
    await s.paid();
    expect(s.paymentsOf("k5")).toEqual(["24.695"]);
    expect(s.paymentsOf("k6")).toEqual(["10.120"]);
    expect(s.inv("k5").outstanding).toBe("0.000");
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([["Card Rounding", "0.005"]]);
  });
});

describe("a sub-unit balance on a whole-unit invoice (#508)", () => {
  it("is refused at Checkout with a clear message, instead of charging ¥1 and making a new ¥0.50 credit", async () => {
    const s = await setup();
    const token = s.invoice("j1", "10000", "JPY", {
      outstanding: "0.50",
      paidAmount: "9999.50",
      paymentStatus: "partial",
    });
    expect((await s.view(token)).paymentOptions.cardChargeNote).toMatch(
      /0\.50 JPY left.*can't be paid online/,
    );
    const res = await s.pay(token);
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/less than the smallest amount a card can be charged in JPY/);
    expect(s.stripe.sessions.size).toBe(0);
    expect(s.credits()).toHaveLength(0);
  });

  it("refuses a whole-unit balance with a fraction too, which staff settle by an exact payment", async () => {
    const s = await setup();
    // As the old code could leave it: a 99.50 ISK total (pre-#459).
    const token = s.invoice("i1", "99.50", "ISK");
    expect((await s.view(token)).paymentOptions.cardChargeNote).toMatch(/fraction of a unit/);
    const res = await s.pay(token);
    expect(res.status).toBe(409);
    expect(res.json.details?.code ?? res.json.code).toBe("below_card_minimum");
    expect(s.stripe.sessions.size).toBe(0);
    // Staff settle it with an exact payment (#508): nothing due, no credit.
    expect(
      (
        await s.t.request("POST", "/api/resources/payments", {
          invoiceSourceId: "i1",
          amount: "99.50",
          date: "2026-12-02",
        })
      ).status,
    ).toBe(201);
    expect(s.inv("i1").outstanding).toBe("0.00");
    expect(s.credits()).toHaveLength(0);
    expect(s.income()).toEqual([]);
  });
});
