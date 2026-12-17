/**
 * POST /api/webhooks/stripe: the only place online payments are recorded.
 *
 * The route handler passes the raw body and the `Stripe-Signature` header; the signature is checked
 * here, inside the Durable Object, against the webhook secret (Worker secret or Settings → Payments).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { checkoutLinks, clients, invoices, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatMinor, parseMinor } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import { cardLabel, forgetPaymentMethod, storeSavedCard } from "../payments/saved-cards";
import { createTypedResource, inTransaction } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import { fromStripeAmount, getSavedCardFromPaymentIntent, verifyStripeSignature } from "../stripe";
import type { SavedCardDetails, StripeConfig } from "../stripe";
import { getStripeConfig, sumMinor, taxFor, toNumber } from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Largest webhook payload we accept. */
export const STRIPE_WEBHOOK_MAX_BYTES = 512 * 1024;

export const StripeWebhookInput = z.object({
  rawBody: z.string(),
  signature: z.string().max(4096).nullable(),
});

type CheckoutSession = Record<string, any>;

export const webhook = defineOp({
  access: "public",
  input: StripeWebhookInput,
  run: async (ctx, { rawBody, signature }) => {
    const { db, sqlite, services } = ctx;
    const stripe = getStripeConfig(ctx);
    if (!stripe?.webhookSecret) throw new OpError(501, "Stripe webhooks are not configured");
    if (rawBody.length > STRIPE_WEBHOOK_MAX_BYTES) throw new OpError(413, "Payload too large");
    if (!(await verifyStripeSignature(rawBody, signature, stripe.webhookSecret)))
      throw new OpError(400, "Invalid signature");

    let event: { id?: string; type?: string; data?: { object?: CheckoutSession } };
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw new OpError(400, "Invalid JSON");
    }
    const type = String(event.type ?? "");
    if (type === "payment_method.detached") {
      const paymentMethodId = stringOrNull(event.data?.object?.id);
      if (paymentMethodId) forgetPaymentMethod(db, paymentMethodId);
      return { ok: true as const };
    }
    if (
      type !== "checkout.session.completed" &&
      type !== "checkout.session.async_payment_succeeded"
    ) {
      return { ok: true as const, ignored: true };
    }
    const session = event.data?.object ?? {};
    if (session.payment_status !== "paid") return { ok: true as const, ignored: true };
    const sessionId = String(session.id ?? "");
    if (!sessionId) throw new OpError(400, "Missing session id");
    const eventKey = `session:${sessionId}`;

    const profile = getBusinessProfile(db);
    const meta = isRecord(session.metadata) ? session.metadata : {};
    const currency = String(session.currency ?? "").toUpperCase() || profile.currency;
    const amountMinor = parseMinor(fromStripeAmount(Number(session.amount_total ?? 0), currency));
    const amount = toNumber(amountMinor);
    const amountText = formatMinor(amountMinor);
    const chargeRef = String(session.payment_intent ?? sessionId);
    const today = todayISO(profile.timezone);

    const recordOrder = (
      paymentSourceId: string,
      invoiceSourceId: string,
      clientSourceId: string | null,
    ) => {
      db.insert(onlinePaymentOrders)
        .values({
          sourceId: `stripe-${sessionId}`,
          paymentSourceId,
          invoiceSourceId,
          clientSourceId,
          gateway: "Stripe",
          chargeId: chargeRef,
          transactionDate: today,
          status: "paid",
          amount: amountText,
          feeAmount: null,
          netAmount: null,
          currencyCode: currency,
          rawJson: {
            checkout_session_id: sessionId,
            payment_intent: session.payment_intent ?? null,
            event_id: event.id ?? null,
          },
        })
        .onConflictDoNothing()
        .run();
    };

    const kind = meta.freshbos_kind;
    if (kind !== "invoice" && kind !== "checkout_link") return { ok: true as const, ignored: true };
    // Read before the transaction (it awaits Stripe); a failed lookup never fails the payment.
    const savedCard =
      kind === "invoice" && meta.save_card === "1"
        ? await cardSavedBySession(ctx, stripe, session)
        : null;

    // The marker and everything recorded for the payment commit together: when any step fails nothing is
    // kept, so Stripe's retry records the payment once instead of finding a payment without its marker.
    return inTransaction(db, () => {
      if (!recordStripeEventOnce(sqlite, eventKey, type))
        return { ok: true as const, duplicate: true };
      if (kind === "invoice") {
        const inv = db
          .select()
          .from(invoices)
          .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
          .get();
        if (!inv) throw new OpError(404, "Invoice not found");
        const payment = createTypedResource(db, "payments", {
          invoiceSourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          amount,
          currencyCode: currency,
          date: today,
          type: "Credit Card",
          gateway: "Stripe",
          transactionId: chargeRef,
          note: `Paid online (Stripe ${chargeRef})`,
        }) as Record<string, unknown>;
        recordOrder(String(payment.sourceId), inv.sourceId, inv.clientSourceId);
        if (savedCard && inv.clientSourceId) {
          storeSavedCard(db, inv.clientSourceId, savedCard);
          services.recordEvent("clients.card_saved", "stripe-webhook", {
            clientSourceId: inv.clientSourceId,
            card: cardLabel(savedCard),
          });
        }
        services.recordEvent("invoice.paid", "stripe-webhook", {
          invoiceSourceId: inv.sourceId,
          invoiceNumber: inv.invoiceNumber,
          organization: inv.organization,
          amount: amountText,
          currencyCode: currency,
        });
      } else {
        const link = db
          .select()
          .from(checkoutLinks)
          .where(eq(checkoutLinks.sourceId, String(meta.checkout_link_source_id ?? "")))
          .get();
        if (!link) throw new OpError(404, "Checkout link not found");
        const customer = isRecord(session.customer_details) ? session.customer_details : {};
        const email = stringOrNull(customer.email ?? session.customer_email)?.toLowerCase() ?? null;
        const fullName = stringOrNull(customer.name) ?? "";
        const [firstName, ...rest] = fullName.split(/\s+/).filter(Boolean);
        const address = isRecord(customer.address) ? customer.address : {};

        let clientRow = email
          ? db
              .select()
              .from(clients)
              .all()
              .find((cl) => (cl.email || "").toLowerCase() === email)
          : undefined;
        if (!clientRow) {
          const created = createTypedResource(db, "clients", {
            organization: fullName || email || "",
            firstName: firstName ?? "",
            lastName: rest.join(" "),
            email: email ?? "",
            pStreet: stringOrNull(address.line1) ?? "",
            pCity: stringOrNull(address.city) ?? "",
            pProvince: stringOrNull(address.state) ?? "",
            pCode: stringOrNull(address.postal_code) ?? "",
            pCountry: stringOrNull(address.country) ?? "",
            currencyCode: currency,
          }) as Record<string, unknown>;
          clientRow = db
            .select()
            .from(clients)
            .where(eq(clients.sourceId, String(created.sourceId)))
            .get();
        }
        const clientSourceId = clientRow?.sourceId ?? null;
        const baseAmount =
          parseMinor(meta.base_amount as string | undefined) > 0
            ? toNumber(parseMinor(meta.base_amount as string))
            : amount;
        const tipAmount = Math.max(0, toNumber(parseMinor(meta.tip_amount as string | undefined)));
        const tax = taxFor(ctx, link.taxSourceId);
        const lines: Array<Record<string, unknown>> = [
          {
            name: link.name || "Payment",
            description: link.description || "",
            qty: 1,
            unitCost: baseAmount,
            taxName1: tax.name,
            taxRate1: tax.rate,
          },
        ];
        if (tipAmount > 0)
          lines.push({ name: "Tip", description: "", qty: 1, unitCost: tipAmount });
        const invoice = createTypedResource(db, "invoices", {
          clientSourceId,
          organization: clientRow?.organization || fullName,
          firstName: clientRow?.firstName || firstName || "",
          lastName: clientRow?.lastName || rest.join(" "),
          createDate: today,
          dueDate: today,
          currencyCode: currency,
          status: "sent",
          description: link.name || "Online payment",
          lines,
        }) as Record<string, unknown>;
        const invoiceSourceId = String(invoice.sourceId);
        const payment = createTypedResource(db, "payments", {
          invoiceSourceId,
          clientSourceId,
          amount,
          currencyCode: currency,
          date: today,
          type: "Credit Card",
          gateway: "Stripe",
          transactionId: chargeRef,
          note: `Paid online via checkout link (Stripe ${chargeRef})`,
        }) as Record<string, unknown>;
        recordOrder(String(payment.sourceId), invoiceSourceId, clientSourceId);
        const nextCount = (link.paymentsCount ?? 0) + 1;
        const nextCollected = formatMinor(sumMinor([link.totalCollected, amountText]));
        const linkRaw = isRecord(link.rawJson) ? link.rawJson : {};
        db.update(checkoutLinks)
          .set({
            paymentsCount: nextCount,
            totalCollected: nextCollected,
            rawJson: { ...linkRaw, payments_count: nextCount, total_collected: nextCollected },
          })
          .where(eq(checkoutLinks.sourceId, link.sourceId))
          .run();
        services.recordEvent("checkout_link.paid", "stripe-webhook", {
          checkoutLinkSourceId: link.sourceId,
          invoiceSourceId,
          amount: amountText,
          currencyCode: currency,
          customerName: clientRow?.organization || fullName,
        });
      }
      return { ok: true as const };
    });
  },
});

/** The card a Checkout payment saved for auto-bill. A failed lookup never fails the payment. */
async function cardSavedBySession(
  ctx: OpContext,
  stripe: StripeConfig,
  session: CheckoutSession,
): Promise<SavedCardDetails | null> {
  const paymentIntentId = stringOrNull(session.payment_intent);
  if (!paymentIntentId || !stringOrNull(session.customer)) return null;
  try {
    return await getSavedCardFromPaymentIntent(stripe, paymentIntentId);
  } catch (err) {
    ctx.services.recordEvent("stripe.card_not_saved", "stripe-webhook", {
      invoiceSourceId: stringOrNull(session.metadata?.invoice_source_id),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return null;
  }
}
