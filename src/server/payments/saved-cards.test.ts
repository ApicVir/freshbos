import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { STRIPE_API_VERSION } from "../stripe";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { getSavedCard } from "./saved-cards";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type Call = { method: string; path: string; params: URLSearchParams; stripeVersion: string | null };

/** A stand-in for the parts of Stripe's API that Freshbos calls. */
function fakeStripe() {
  const calls: Call[] = [];
  let sessions = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      calls.push({
        method,
        path: u.pathname,
        params,
        stripeVersion: headers.get("Stripe-Version"),
      });
      if (method === "POST" && u.pathname === "/v1/checkout/sessions") {
        sessions += 1;
        return Response.json({
          id: `cs_${sessions}`,
          url: `https://checkout.stripe.com/c/cs_${sessions}`,
        });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/checkout/sessions/")) {
        const id = u.pathname.split("/").pop();
        return Response.json({
          id,
          status: "open",
          url: `https://checkout.stripe.com/c/${id}`,
          amount_total: 8000,
          currency: "usd",
          payment_status: "unpaid",
        });
      }
      if (method === "POST" && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(u.pathname)) {
        return Response.json({ id: u.pathname.split("/")[4], status: "expired" });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/payment_intents/")) {
        return Response.json({
          id: u.pathname.split("/").pop(),
          customer: "cus_1",
          payment_method: {
            id: "pm_1",
            type: "card",
            card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2030 },
          },
        });
      }
      if (method === "POST" && /^\/v1\/payment_methods\/[^/]+\/detach$/.test(u.pathname)) {
        return Response.json({ id: u.pathname.split("/")[3], customer: null });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    calls,
    posts: (path: string) => calls.filter((c) => c.method === "POST" && c.path === path),
  };
}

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
      email: "ap@example.com",
    })
  ).json.data;
  const template = async (body: Record<string, unknown>) => {
    const res = await t.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      amount: "1500.00",
      description: "Monthly retainer",
      nextDate: "2027-01-01",
      ...body,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data as { sourceId: string };
  };
  const sentInvoice = (amount: number) => {
    const inv = createTypedResource(t.db, "invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2027-01-01",
      dueDate: "2027-01-31",
      lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
    }) as Record<string, unknown>;
    return String(inv.sourceId);
  };
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const payments = (invoiceSourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === invoiceSourceId && p.visibilityState !== 1);
  const saveCard = () =>
    t.db
      .insert(schema.clientPaymentMethods)
      .values({
        clientSourceId: client.sourceId,
        provider: "stripe",
        customerId: "cus_1",
        paymentMethodId: "pm_1",
        brand: "visa",
        last4: "4242",
        expMonth: 4,
        expYear: 2030,
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      })
      .run();
  return { t, client, template, sentInvoice, webhook, payments, saveCard };
}

describe("saving a card at Checkout", () => {
  it("asks Stripe to save the card only for clients with an auto-bill template, and stores it from the webhook", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invoiceId = s.sentInvoice(80);
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", invoiceId);
    const pay = () => s.t.request("POST", `/api/public/invoices/${token}/pay`, {});

    // No auto-bill template: a one-time payment, as before.
    expect((await pay()).status).toBe(200);
    expect(
      stripe
        .posts("/v1/checkout/sessions")[0]
        .params.get("payment_intent_data[setup_future_usage]"),
    ).toBeNull();

    const tpl = await s.template({ autoBill: true, status: "paused" });
    expect(
      s.t.db
        .select()
        .from(schema.recurringProfiles)
        .all()
        .find((p) => p.sourceId === tpl.sourceId)?.autoBill,
    ).toBe(true);
    expect((await pay()).status).toBe(200);
    const saving = stripe.posts("/v1/checkout/sessions")[1].params;
    expect(saving.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
    expect(saving.get("customer_creation")).toBe("always");
    expect(saving.get("metadata[save_card]")).toBe("1");

    const completed = {
      id: "evt_cs_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_checkout_2",
          customer: "cus_1",
          metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceId, save_card: "1" },
        },
      },
    };
    expect((await s.webhook(completed)).status).toBe(200);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toMatchObject({
      customerId: "cus_1",
      paymentMethodId: "pm_1",
      brand: "visa",
      last4: "4242",
    });
    const lookup = stripe.calls.find(
      (c) => c.method === "GET" && c.path === "/v1/payment_intents/pi_checkout_2",
    );
    expect(lookup?.stripeVersion).toBe(STRIPE_API_VERSION);
    expect(s.payments(invoiceId)).toHaveLength(1);
    // Checkout's own PaymentIntent event is not a second payment.
    const checkoutIntent = {
      id: "evt_pi_checkout_2",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_checkout_2",
          amount_received: 8000,
          currency: "usd",
          metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceId },
        },
      },
    };
    expect((await s.webhook(checkoutIntent)).json).toMatchObject({ ignored: true });
    expect(s.payments(invoiceId)).toHaveLength(1);

    // The owner sees brand and last 4 only.
    const card = await s.t.request("GET", `/api/clients/${s.client.sourceId}/saved-card`);
    expect(card.json).toMatchObject({
      data: { brand: "visa", last4: "4242", expMonth: 4, expYear: 2030 },
      autoBill: { enabled: true, stripeReady: true },
    });
    expect(JSON.stringify(card.json)).not.toMatch(/pm_1|cus_1/);

    // The next Checkout reuses the Stripe customer.
    const next = s.sentInvoice(20);
    const nextToken = getOrCreatePublicToken(s.t.sqlite, "invoice", next);
    expect((await s.t.request("POST", `/api/public/invoices/${nextToken}/pay`, {})).status).toBe(
      200,
    );
    const reuse = stripe.posts("/v1/checkout/sessions")[2].params;
    expect(reuse.get("customer")).toBe("cus_1");
    expect(reuse.get("customer_creation")).toBeNull();
  });
});

describe("removing a saved card", () => {
  it("detaches it in Stripe and forgets it; a card removed in Stripe is forgotten too", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.saveCard();
    const path = `/api/clients/${s.client.sourceId}/saved-card`;
    expect((await s.t.request("DELETE", path)).status).toBe(200);
    expect(stripe.posts("/v1/payment_methods/pm_1/detach")).toHaveLength(1);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toBeNull();
    expect((await s.t.request("DELETE", path)).status).toBe(404);
    expect((await s.t.request("GET", path)).json).toMatchObject({ data: null });

    s.saveCard();
    expect(
      (
        await s.webhook({
          id: "evt_detach",
          type: "payment_method.detached",
          data: { object: { id: "pm_1" } },
        })
      ).status,
    ).toBe(200);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toBeNull();
  });

  it("only owners and admins can remove it", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.saveCard();
    const path = `/api/clients/${s.client.sourceId}/saved-card`;
    const ownerCookie = s.t.getCookie();
    const invited = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Manager",
      email: "manager@example.com",
      role: "manager",
    });
    expect(invited.status).toBe(201);
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    expect(
      (
        await s.t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    expect((await s.t.request("DELETE", path)).status).toBe(403);
    expect(stripe.posts("/v1/payment_methods/pm_1/detach")).toHaveLength(0);
    expect(getSavedCard(s.t.db, s.client.sourceId)).not.toBeNull();
    s.t.setCookie(ownerCookie);
    expect((await s.t.request("DELETE", path)).status).toBe(200);
  });

  it("is 404 for an unknown client", async () => {
    const s = await setup();
    expect((await s.t.request("GET", "/api/clients/nope/saved-card")).status).toBe(404);
  });
});
