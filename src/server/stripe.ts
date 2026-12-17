/**
 * Minimal Stripe integration over the REST API (no SDK dependency):
 * - create a Checkout Session for a server-computed amount,
 * - verify webhook signatures (`Stripe-Signature`, HMAC-SHA256, 5 minute tolerance).
 * Payments are only recorded from verified webhooks; nothing here pretends a charge happened.
 */
import { parseMinor } from "../shared/money";

export type StripeConfig = { secretKey: string; webhookSecret: string | null };

/** Currencies Stripe treats as zero-decimal (amounts are not multiplied by 100). */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

/** Amount in Stripe's smallest currency unit, computed exactly (no float multiplication). */
export function toStripeAmount(amount: number | string, currency: string): number {
  return parseMinor(amount, ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2);
}

export function fromStripeAmount(amount: number, currency: string): number {
  const cur = currency.toUpperCase();
  return ZERO_DECIMAL.has(cur) ? amount : amount / 100;
}

export async function createStripeCheckoutSession(
  config: StripeConfig,
  input: {
    amount: number;
    currency: string;
    productName: string;
    successUrl: string;
    cancelUrl: string;
    customerEmail?: string | null;
    metadata: Record<string, string>;
  },
): Promise<{ id: string; url: string }> {
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", input.successUrl);
  params.set("cancel_url", input.cancelUrl);
  if (input.customerEmail) params.set("customer_email", input.customerEmail);
  params.set("line_items[0][price_data][currency]", input.currency.toLowerCase());
  params.set(
    "line_items[0][price_data][product_data][name]",
    input.productName.slice(0, 250) || "Payment",
  );
  params.set(
    "line_items[0][price_data][unit_amount]",
    String(toStripeAmount(input.amount, input.currency)),
  );
  params.set("line_items[0][quantity]", "1");
  for (const [k, v] of Object.entries(input.metadata)) {
    params.set(`metadata[${k}]`, v);
    params.set(`payment_intent_data[metadata][${k}]`, v);
  }

  const resp = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const json = (await resp.json().catch(() => ({}))) as {
    id?: string;
    url?: string;
    error?: { message?: string };
  };
  if (!resp.ok || !json.url || !json.id) {
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  }
  return { id: json.id, url: json.url };
}

export type StripeCheckoutSessionState = {
  /** `open`, `complete` or `expired`. */
  status: string | null;
  url: string | null;
  amountTotal: number | null;
  /** Lowercase ISO code. */
  currency: string | null;
  /** `paid`, `unpaid` or `no_payment_required`. */
  paymentStatus: string | null;
  /** The PaymentIntent's status: `processing` while a bank debit clears, `requires_payment_method` after it failed. */
  paymentIntentStatus: string | null;
};

/** A Checkout Session's state, or null when Stripe has no such session. */
export async function getStripeCheckoutSession(
  config: StripeConfig,
  id: string,
): Promise<StripeCheckoutSessionState | null> {
  const resp = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent`,
    {
      headers: { Authorization: `Bearer ${config.secretKey}` },
    },
  );
  if (resp.status === 404) return null;
  const json = (await resp.json().catch(() => ({}))) as {
    status?: string;
    url?: string;
    amount_total?: number;
    currency?: string;
    payment_status?: string;
    payment_intent?: { status?: string } | string | null;
    error?: { message?: string };
  };
  if (!resp.ok)
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  return {
    status: json.status ?? null,
    url: json.url ?? null,
    amountTotal: typeof json.amount_total === "number" ? json.amount_total : null,
    currency: json.currency?.toLowerCase() ?? null,
    paymentStatus: json.payment_status ?? null,
    paymentIntentStatus:
      typeof json.payment_intent === "object" && json.payment_intent
        ? (json.payment_intent.status ?? null)
        : null,
  };
}

/** Expires an open Checkout Session, so the customer can no longer pay it. */
export async function expireStripeCheckoutSession(config: StripeConfig, id: string): Promise<void> {
  const resp = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}/expire`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.secretKey}` },
    },
  );
  if (!resp.ok) {
    const json = (await resp.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  }
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Verifies a `Stripe-Signature` header against the raw request body (WebCrypto HMAC-SHA256, so it
 * runs the same in Workers and in tests).
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim());
  const timestamp = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`)),
  );
  return signatures.some((sig) => {
    const given = hexToBytes(sig);
    return given !== null && constantTimeEqual(given, expected);
  });
}
