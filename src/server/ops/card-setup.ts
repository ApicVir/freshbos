/**
 * Saving a client's card or bank account without charging it (src/server/payments/card-setup.ts).
 *
 * - POST /api/clients/:sourceId/card-request (owners and admins): "Request card details" emails the
 *   client a one-time link to their client account (7 days) that opens "Add a payment method".
 *   Used from the client's page and from a recurring template with AutoPay.
 * - POST /api/portal/card-setup: the signed-in client's account holder starts a setup-mode Stripe
 *   Checkout ("Add a payment method" / "Update payment method") and is sent to it.
 * - GET /api/portal/card-setup: back from Stripe, the client's latest setup is read from Stripe and
 *   recorded if its webhook hasn't arrived yet (Stripe's success_url check).
 */
import { desc, and, eq } from "drizzle-orm";
import { z } from "zod";
import { clients, sentEmails } from "../../db/schema";
import { clientDocumentLocale } from "../document-locale";
import {
  hasVerifyingSetup,
  latestPendingSetup,
  settleCardSetupSession,
  startCardSetup,
} from "../payments/card-setup";
import { getSavedCard, padPayerType, savedCardDto } from "../payments/saved-cards";
import { getBusinessProfile } from "../settings-store";
import { stripeCheckoutLocale } from "../stripe";
import { emailClientSignInLink, requirePortalAuth } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { getStripeCheckoutConfig, publicBase, publicRateLimit } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const CARD_REQUEST_EMAIL_TYPE = "client_card_request";

/** When the client was last sent "Request card details", or null. */
export function lastCardRequestAt(ctx: Pick<OpContext, "db">, clientSourceId: string) {
  const row = ctx.db
    .select({ sentAt: sentEmails.sentAt })
    .from(sentEmails)
    .where(
      and(
        eq(sentEmails.clientSourceId, clientSourceId),
        eq(sentEmails.entityType, CARD_REQUEST_EMAIL_TYPE),
        eq(sentEmails.status, "sent"),
      ),
    )
    .orderBy(desc(sentEmails.sentAt))
    .get();
  return row?.sentAt ?? null;
}

function clientCurrency(ctx: OpContext, client: typeof clients.$inferSelect): string {
  return (client.currencyCode || getBusinessProfile(ctx.db).currency || "USD").toUpperCase();
}

export const CardRequestInput = z.object({ sourceId: z.string().min(1).max(200) });

/** POST /api/clients/:sourceId/card-request: emails the client a link to add a payment method. */
export const requestCard = defineOp({
  access: "session",
  input: CardRequestInput,
  run: async (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can request card details");
    const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    if (!client || (client.visibilityState ?? 0) === 1) throw new OpError(404, "Client not found");
    assertVisible(ctx, "clients", client);
    // The link opens Stripe's page: without Stripe the client couldn't add anything.
    if (!getStripeCheckoutConfig(ctx))
      throw new OpError(
        409,
        "Set up Stripe in Settings → Payments before requesting card details.",
      );
    const { email, sentAt } = await emailClientSignInLink(ctx, client, {
      templateId: "card_request",
      entityType: CARD_REQUEST_EMAIL_TYPE,
      what: "a card details request",
      query: "?card=add",
    });
    ctx.services.recordEvent("clients.card_requested", "domain-api", {
      userSourceId: auth.userSourceId,
      clientSourceId: client.sourceId,
    });
    return { ok: true as const, email, requestedAt: sentAt };
  },
});

/** POST /api/portal/card-setup: a setup-mode Stripe Checkout for the signed-in client. */
export const portalStartCardSetup = defineOp({
  access: "public",
  run: async (ctx) => {
    publicRateLimit(ctx, "portal-card-setup", 10);
    const { client, role } = requirePortalAuth(ctx);
    // Whose card pays the client's invoices automatically is for the client, not a team member.
    if (role !== "holder")
      throw new OpError(403, "Only the account holder can add a payment method.", {
        code: "not_account_holder",
      });
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", { code: "payment_unavailable" });
    const base = publicBase(ctx);
    try {
      const session = await startCardSetup(
        { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
        stripe,
        {
          client,
          currency: clientCurrency(ctx, client),
          successUrl: `${base}/portal?card=saved`,
          cancelUrl: `${base}/portal?card=cancelled`,
          locale: stripeCheckoutLocale(clientDocumentLocale(ctx.db, client.sourceId)),
          businessName: getBusinessProfile(ctx.db).name || null,
          payerType: padPayerType(ctx.db, client.sourceId),
          startedBy: "client",
        },
      );
      // If its webhook never comes, the alarm reads it from Stripe (card-setup.ts).
      await ctx.services.scheduleAlarm?.(Date.now() + 60 * 60 * 1000);
      return { ok: true as const, url: session.url };
    } catch (err) {
      ctx.services.recordEvent("stripe.card_setup_failed", "client-portal", {
        clientSourceId: client.sourceId,
        message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      });
      throw new OpError(
        502,
        "The secure payment page couldn't be opened. Please try again later.",
        {
          code: "payment_unavailable",
        },
      );
    }
  },
});

/**
 * GET /api/portal/card-setup: back from Stripe. Records the client's latest setup if its webhook
 * hasn't yet, and says where it stands: "saved", "verifying" (a bank account waiting for
 * micro-deposits), "open" or "none".
 */
export const portalCardSetupStatus = defineOp({
  access: "public",
  run: async (ctx) => {
    publicRateLimit(ctx, "portal-card-setup-status", 30);
    const { client } = requirePortalAuth(ctx);
    const stripe = getStripeCheckoutConfig(ctx);
    const pending = latestPendingSetup(ctx.db, client.sourceId);
    let state: string = pending ? pending.status : "none";
    if (stripe && pending) {
      try {
        state = await settleCardSetupSession(
          { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent },
          stripe,
          pending.sessionId,
          { actor: "client-portal" },
        );
      } catch {
        // Stripe couldn't be reached: the webhook or the alarm records it.
      }
    }
    const card = getSavedCard(ctx.db, client.sourceId);
    const status =
      state === "saved" || state === "duplicate"
        ? "saved"
        : state === "verifying" || hasVerifyingSetup(ctx.db, client.sourceId)
          ? "verifying"
          : state === "open"
            ? "open"
            : "none";
    return { ok: true as const, status, data: card ? savedCardDto(card) : null };
  },
});

export const cardSetupOps = {
  "clients.requestCard": requestCard,
  "portal.startCardSetup": portalStartCardSetup,
  "portal.cardSetupStatus": portalCardSetupStatus,
} as const;
