/**
 * Paying an invoice with the saved card or bank account from the client portal (#553).
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { isInvoicePayable } from "./public-shared";
import { storeSavedCard } from "../payments/saved-cards";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_portal_saved";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

let ipCounter = 0;
const nextIp = () => `10.53.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

type Call = { method: string; path: string; params: URLSearchParams; key: string | null };

/** Stripe's off-session PaymentIntents and Checkout Sessions, as far as paying with a saved method uses them. */
function fakeStripe(
  opts: {
    offSession?: "succeeded" | "processing" | "sca" | "decline";
    session?: { status: string; payment_status?: string };
    /** Answers the charge only after this promise settles (a slow Stripe, for a double click). */
    hold?: Promise<void>;
  } = {},
) {
  const calls: Call[] = [];
  const intents = new Map<string, Record<string, any>>();
  const byKey = new Map<string, string>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      calls.push({ method, path: u.pathname, params, key: headers.get("Idempotency-Key") });
      if (method === "POST" && u.pathname === "/v1/payment_intents") {
        if (opts.hold) await opts.hold;
        const key = headers.get("Idempotency-Key");
        const known = key ? byKey.get(key) : undefined;
        if (known) return Response.json(intents.get(known));
        const id = `pi_ps${intents.size + 1}`;
        if (key) byKey.set(key, id);
        const metadata: Record<string, string> = {};
        for (const [k, v] of params) {
          const m = /^metadata\[(.+)\]$/.exec(k);
          if (m) metadata[m[1]] = v;
        }
        const pi: Record<string, any> = {
          id,
          object: "payment_intent",
          amount: Number(params.get("amount")),
          currency: params.get("currency"),
          customer: params.get("customer"),
          status: "requires_payment_method",
          metadata,
        };
        intents.set(id, pi);
        const mode = opts.offSession ?? "succeeded";
        if (mode === "sca" || mode === "decline") {
          const error =
            mode === "sca"
              ? {
                  code: "authentication_required",
                  message: "This payment requires authentication.",
                  payment_intent: { id },
                }
              : {
                  code: "card_declined",
                  decline_code: "insufficient_funds",
                  message: "Your card has insufficient funds.",
                  payment_intent: { id },
                };
          return Response.json({ error }, { status: 402 });
        }
        pi.status = mode;
        return Response.json(pi);
      }
      const get = /^\/v1\/payment_intents\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && get) {
        const pi = intents.get(get[1]);
        if (!pi) return Response.json({ error: { message: "No such" } }, { status: 404 });
        return Response.json({
          ...pi,
          amount_received: pi.status === "succeeded" ? pi.amount : 0,
          payment_method: {
            id: "pm_acme",
            type: "card",
            card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2031 },
          },
          latest_charge: { id: "ch_ps", payment_method_details: { type: "card", card: {} } },
        });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/checkout/sessions/")) {
        const sess = opts.session ?? { status: "expired" };
        return Response.json({
          id: u.pathname.split("/").pop(),
          status: sess.status,
          url: sess.status === "open" ? "https://checkout.stripe.com/c/x" : null,
          amount_total: 10000,
          currency: "usd",
          payment_status: sess.payment_status ?? "unpaid",
          payment_intent: null,
          metadata: {},
        });
      }
      if (method === "POST" && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(u.pathname)) {
        if (opts.session) opts.session.status = "expired";
        return Response.json({ id: u.pathname.split("/")[4], status: "expired" });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    calls,
    intents,
    charges: () => calls.filter((c) => c.method === "POST" && c.path === "/v1/payment_intents"),
  };
}

const visa = {
  customerId: "cus_acme",
  paymentMethodId: "pm_acme",
  brand: "visa",
  last4: "4242",
  expMonth: 4,
  expYear: 2031,
};

async function setup(opts: { stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe === false
      ? {}
      : { stripeSecretKey: "sk_test_saved", stripeWebhookSecret: WEBHOOK_SECRET },
  );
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
  if (opts.stripe !== false) writeSettingsSection(t.db, "payments", { stripe: true });
  const staffCookie = t.getCookie();
  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  addClient("c-acme", { organization: "Acme Inc.", email: "ap@acme.example.com" });
  addClient("c-globex", { organization: "Globex", email: "billing@globex.example.com" });
  t.db
    .insert(schema.clientPortalMembers)
    .values({
      sourceId: "m-lee",
      clientSourceId: "c-acme",
      email: "lee@acme.example.com",
      createdAt: "2026-12-01T00:00:00.000Z",
    })
    .run();

  const invoice = (sourceId: string, values: Partial<typeof schema.invoices.$inferInsert>) => {
    t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId.toUpperCase(),
        status: "sent",
        currencyCode: "USD",
        createDate: "2026-11-01",
        paidAmount: "0",
        amount: "100.00",
        outstanding: "100.00",
        rawJson: {},
        ...values,
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  };
  const tokens = {
    a1: invoice("a1", { clientSourceId: "c-acme" }),
    aDeposit: invoice("a-dep", { clientSourceId: "c-acme", rawJson: { depositPercent: 40 } }),
    aEur: invoice("a-eur", { clientSourceId: "c-acme", currencyCode: "EUR" }),
    aDraft: invoice("a-draft", { clientSourceId: "c-acme", status: "draft" }),
    aDeleted: invoice("a-del", { clientSourceId: "c-acme", visibilityState: 1 }),
    g1: invoice("g1", { clientSourceId: "c-globex", amount: "5000.00", outstanding: "5000.00" }),
  };

  const portalCookie = (clientSourceId: string, email: string) =>
    `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(t.sqlite, clientSourceId, email).token)}`;
  const acme = portalCookie("c-acme", "ap@acme.example.com");
  const lee = portalCookie("c-acme", "lee@acme.example.com");
  const globex = portalCookie("c-globex", "billing@globex.example.com");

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
  let req = 0;
  const pay = (
    token: string,
    extra: { amount?: string; requestId?: string } = {},
    cookie: string = acme,
  ) =>
    call(
      "POST",
      "/api/portal/pay-saved",
      { token, requestId: extra.requestId ?? `req-${String(++req).padStart(6, "0")}`, ...extra },
      cookie,
    );
  const info = (token?: string, cookie: string = acme) =>
    call(
      "GET",
      `/api/portal/pay-saved${token ? `?token=${encodeURIComponent(token)}` : ""}`,
      undefined,
      cookie,
    );
  const inv = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!;
  const paymentsOf = (sourceId: string) =>
    t.db.select().from(schema.payments).where(eq(schema.payments.invoiceSourceId, sourceId)).all();
  const webhook = async (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
    const res = await t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
      body: raw,
    });
    return res.status;
  };
  return { t, staffCookie, tokens, acme, lee, globex, call, pay, info, inv, paymentsOf, webhook };
}

describe("paying with the saved method in the client portal", () => {
  it("offers the account holder's saved card, without Stripe's ids", async () => {
    const s = await setup();
    fakeStripe();
    expect((await s.info()).json.data).toBeNull();
    storeSavedCard(s.t.db, "c-acme", visa);
    const res = await s.info();
    expect(res.json.data).toEqual({
      kind: "card",
      brand: "visa",
      last4: "4242",
      label: "Visa ending 4242",
    });
    expect(JSON.stringify(res.json)).not.toMatch(/pm_acme|cus_acme/);
    // For an invoice: only one of theirs that can be paid now.
    expect((await s.info(s.tokens.a1)).json.data.last4).toBe("4242");
    expect((await s.info(s.tokens.g1)).json.data).toBeNull();
    expect((await s.info(s.tokens.aDraft)).json.data).toBeNull();
    expect((await s.info(s.tokens.aDeleted)).json.data).toBeNull();
    // An invited co-worker pays with their own card in Checkout.
    expect((await s.info(undefined, s.lee)).json.data).toBeNull();
    // An expired card isn't offered.
    storeSavedCard(s.t.db, "c-acme", { ...visa, expYear: 2020 });
    expect((await s.info()).json.data).toBeNull();
  });

  it("charges the saved card once and records the payment; a double click is one charge", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", visa);
    const res = await s.pay(s.tokens.a1, { requestId: "req-click001" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toEqual({
      status: "succeeded",
      method: "Visa ending 4242",
      amount: "100.00",
      currencyCode: "USD",
    });
    const [charge] = stripe.charges();
    expect(charge.params.get("amount")).toBe("10000");
    expect(charge.params.get("customer")).toBe("cus_acme");
    expect(charge.params.get("payment_method")).toBe("pm_acme");
    expect(charge.params.get("off_session")).toBe("true");
    expect(charge.key).toContain("freshbos-portal-saved-a1-req-click001");
    expect(charge.params.get("metadata[charged_by]")).toBe("ap@acme.example.com (client portal)");
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.paymentsOf("a1")[0].amount).toBe("100.00");

    // The same click again: nothing left to pay, and no second charge.
    const again = await s.pay(s.tokens.a1, { requestId: "req-click001" });
    expect(again.status).toBe(409);
    expect(stripe.charges()).toHaveLength(1);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("two clicks at once are one charge", async () => {
    const s = await setup();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const stripe = fakeStripe({ hold });
    storeSavedCard(s.t.db, "c-acme", visa);
    const first = s.pay(s.tokens.a1, { requestId: "req-twice001" });
    const second = s.pay(s.tokens.a1, { requestId: "req-twice002" });
    await new Promise((r) => setTimeout(r, 20));
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(stripe.charges()).toHaveLength(1);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("keeps the invoice's own amount rules: the deposit, not any amount", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", visa);
    expect((await s.pay(s.tokens.aDeposit, { amount: "12.34" })).status).toBe(400);
    expect(stripe.charges()).toHaveLength(0);
    const res = await s.pay(s.tokens.aDeposit, { amount: "40.00" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.amount).toBe("40.00");
    expect(s.paymentsOf("a-dep")[0].amount).toBe("40.00");
  });

  it("refuses another client's invoice, drafts and deleted invoices like unknown ones, before Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", visa);
    storeSavedCard(s.t.db, "c-globex", { ...visa, customerId: "cus_g", paymentMethodId: "pm_g" });
    // Acme can't charge its card for Globex's invoice, nor Globex's card for Acme's.
    expect((await s.pay(s.tokens.g1)).status).toBe(404);
    expect((await s.pay(s.tokens.a1, {}, s.globex)).status).toBe(404);
    expect((await s.pay(s.tokens.aDraft)).status).toBe(404);
    expect((await s.pay(s.tokens.aDeleted)).status).toBe(404);
    expect((await s.pay("no-such-token")).status).toBe(404);
    expect(stripe.charges()).toHaveLength(0);
    expect(s.paymentsOf("g1")).toHaveLength(0);
  });

  it("needs the account holder's portal session", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", visa);
    // Asked by every invoice page: nothing without a portal session.
    expect((await s.call("GET", "/api/portal/pay-saved")).json.data).toBeNull();
    expect((await s.pay(s.tokens.a1, {}, "")).status).toBe(401);
    expect((await s.pay(s.tokens.a1, {}, s.staffCookie)).status).toBe(401);
    expect(
      (await s.call("GET", `/api/portal/pay-saved?token=${s.tokens.a1}`, undefined, s.staffCookie))
        .json.data,
    ).toBeNull();
    const member = await s.pay(s.tokens.a1, {}, s.lee);
    expect(member.status).toBe(403);
    expect(member.json.code).toBe("not_account_holder");
    expect(stripe.charges()).toHaveLength(0);
  });

  it("without a saved method, an expired one, a bank debit in another currency or Stripe, nothing is charged", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect((await s.pay(s.tokens.a1)).json.code).toBe("no_saved_method");
    storeSavedCard(s.t.db, "c-acme", { ...visa, expYear: 2020 });
    expect((await s.pay(s.tokens.a1)).json.code).toBe("no_saved_method");
    storeSavedCard(s.t.db, "c-acme", {
      ...visa,
      methodType: "us_bank_account",
      brand: null,
      expMonth: null,
      expYear: null,
      last4: "6789",
    } as any);
    expect((await s.pay(s.tokens.aEur)).json.code).toBe("no_saved_method");
    expect(stripe.charges()).toHaveLength(0);

    const off = await setup({ stripe: false });
    storeSavedCard(off.t.db, "c-acme", visa);
    expect((await off.pay(off.tokens.a1)).status).toBe(501);
  });

  it("a bank debit is processing until Stripe's webhook, and the invoice can't be paid again meanwhile", async () => {
    const s = await setup();
    const stripe = fakeStripe({ offSession: "processing" });
    storeSavedCard(s.t.db, "c-acme", {
      ...visa,
      methodType: "us_bank_account",
      brand: null,
      expMonth: null,
      expYear: null,
      last4: "6789",
    } as any);
    const res = await s.pay(s.tokens.a1);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.status).toBe("processing");
    expect(s.paymentsOf("a1")).toHaveLength(0);
    expect(isInvoicePayable(s.inv("a1"))).toBe(false);
    // Neither the saved method nor Checkout can pay it again while it clears.
    expect((await s.pay(s.tokens.a1)).status).toBe(409);
    expect(
      (await s.call("POST", "/api/portal/checkout", { invoices: [{ token: s.tokens.a1 }] }, s.acme))
        .status,
    ).toBe(409);
    expect(stripe.charges()).toHaveLength(1);

    // Stripe says it cleared: recorded once.
    const pi = stripe.intents.get("pi_ps1")!;
    pi.status = "succeeded";
    const event = {
      id: "evt_ps1",
      type: "payment_intent.succeeded",
      data: { object: { ...pi, amount_received: pi.amount } },
    };
    expect(await s.webhook(event)).toBe(200);
    expect(await s.webhook(event)).toBe(200);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("a bank that wants the cardholder to confirm answers requires_authentication, and the invoice stays payable", async () => {
    const s = await setup();
    fakeStripe({ offSession: "sca" });
    storeSavedCard(s.t.db, "c-acme", visa);
    const res = await s.pay(s.tokens.a1);
    expect(res.status).toBe(200);
    expect(res.json.data.status).toBe("requires_authentication");
    expect(s.paymentsOf("a1")).toHaveLength(0);
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  });

  it("a decline charges nothing and doesn't pass Stripe's text on", async () => {
    const s = await setup();
    fakeStripe({ offSession: "decline" });
    storeSavedCard(s.t.db, "c-acme", visa);
    const res = await s.pay(s.tokens.a1);
    expect(res.json.data.status).toBe("declined");
    expect(JSON.stringify(res.json)).not.toContain("insufficient");
    expect(isInvoicePayable(s.inv("a1"))).toBe(true);
  });

  it("closes a Checkout the client left open for the invoice before charging (#344)", async () => {
    const s = await setup();
    const session = { status: "open" };
    const stripe = fakeStripe({ session });
    storeSavedCard(s.t.db, "c-acme", visa);
    const row = s.inv("a1");
    s.t.db
      .update(schema.invoices)
      .set({ rawJson: { ...(row.rawJson as object), stripe_checkout: { id: "cs_open1" } } })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    const res = await s.pay(s.tokens.a1);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(
      stripe.calls.some(
        (c) => c.method === "POST" && c.path === "/v1/checkout/sessions/cs_open1/expire",
      ),
    ).toBe(true);
    expect(session.status).toBe("expired");
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("refuses to charge when the open Checkout was already paid", async () => {
    const s = await setup();
    const stripe = fakeStripe({ session: { status: "complete", payment_status: "paid" } });
    storeSavedCard(s.t.db, "c-acme", visa);
    const row = s.inv("a1");
    s.t.db
      .update(schema.invoices)
      .set({ rawJson: { ...(row.rawJson as object), stripe_checkout: { id: "cs_paid1" } } })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    const res = await s.pay(s.tokens.a1);
    expect(res.status).toBe(409);
    expect(stripe.charges()).toHaveLength(0);
  });
});
