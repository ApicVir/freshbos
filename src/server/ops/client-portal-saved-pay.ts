/**
 * Pay an invoice with the saved card or bank account, from the client portal (#553). FreshBooks:
 * "Once the payment details are saved, you can re-use it anytime you pay another invoice"
 * (https://support.freshbooks.com/hc/en-us/articles/115011425548). Stripe Checkout doesn't show a
 * method saved with setup_future_usage again, so the portal charges it itself, off-session, the way
 * staff do with Charge Card (./virtual-terminal.ts, chargeSavedMethod):
 *
 * - GET /api/portal/pay-saved[?token=…]: the saved method the signed-in client can pay with, or null
 *   (also when nobody is signed in: an invoice's page asks on every visit). With an invoice token,
 *   only when that invoice is theirs and can be paid online now.
 * - POST /api/portal/pay-saved { token, amount?, requestId }: charges it for one invoice. The amount
 *   follows the invoice's own rules (balance, deposit, installment, partial), checked like Checkout,
 *   and is charged in a step Stripe can charge (#523). A Checkout the client left open for the
 *   invoice is closed first, so it can't be paid as well (#344). The invoice is marked pending before
 *   Stripe is asked, which turns its pay links off; the idempotency key is per invoice, request and
 *   amount, so a double click or a retry is one charge. A card that succeeds is recorded straight
 *   away; a bank debit is "processing" until Stripe's webhook. A bank that wants the cardholder to
 *   confirm (SCA) answers requires_authentication: the page sends the client to Checkout instead.
 *
 * Security: the client comes only from the portal session; another client's invoice, a draft or a
 * deleted one answers 404 like an unknown token. Only the account holder pays with the saved method:
 * it's theirs, and an invited co-worker pays with their own card in Checkout.
 */
import { z } from "zod";
import { formatCurrencyMinor } from "../../shared/money";
import { getSavedCard, isSavedCardExpired, savedCardDto } from "../payments/saved-cards";
import type { SavedCardRow } from "../payments/saved-cards";
import { getBusinessProfile } from "../settings-store";
import { allocate, currencyOf } from "./client-portal-pay";
import { requireFullPortalAccess, requirePortalAuth } from "./client-portal";
import type { PortalAuth } from "./client-portal";
import { oneAtATime } from "./public";
import {
  assertStripeCurrency,
  findInvoiceByToken,
  getStripeCheckoutConfig,
  isInvoiceDraft,
  isInvoicePayable,
  onlinePaymentProviders,
  publicRateLimit,
} from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { chargeSavedMethod, closeClientCheckout } from "./virtual-terminal";
import type { SavedChargeActor } from "./virtual-terminal";

export const PortalSavedPayInfoInput = z.object({
  token: z.string().min(1).max(200).optional(),
});

export const PortalSavedPayInput = z.object({
  token: z.string().min(1).max(200),
  amount: z
    .union([z.number(), z.string().max(40)])
    .optional()
    .nullable(),
  /** Made once per Pay click in the browser: a retried request is the same charge. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});

/** The one currency a saved bank debit takes (ACH in USD, PAD in CAD, SEPA in EUR); a card takes any. */
const BANK_CURRENCY: Record<string, string> = {
  us_bank_account: "USD",
  acss_debit: "CAD",
  sepa_debit: "EUR",
};

function methodTakes(card: SavedCardRow, currency: string): boolean {
  const only = BANK_CURRENCY[card.methodType ?? "card"];
  return !only || only === currency.toUpperCase();
}

/** The holder's saved method that can pay now, in `currency` when given; else null. */
function usableMethod(ctx: OpContext, auth: PortalAuth, currency?: string): SavedCardRow | null {
  if (auth.role !== "holder" || auth.access !== "full") return null;
  const stripe = getStripeCheckoutConfig(ctx);
  if (!stripe) return null;
  const card = getSavedCard(ctx.db, auth.client.sourceId);
  if (!card || isSavedCardExpired(card)) return null;
  const cur = (
    currency ||
    auth.client.currencyCode ||
    getBusinessProfile(ctx.db).currency ||
    "USD"
  ).toUpperCase();
  if (!methodTakes(card, cur) || !onlinePaymentProviders(ctx, cur).stripe) return null;
  return card;
}

/** GET /api/portal/pay-saved: the saved method the signed-in client can pay with (brand, last 4). */
export const portalSavedPayInfo = defineOp({
  access: "public",
  input: PortalSavedPayInfoInput,
  run: (ctx, input) => {
    publicRateLimit(ctx, "portal-pay-saved-info", 120);
    // An invoice's page asks whoever opens it: without a portal session there's simply nothing.
    let auth: PortalAuth;
    try {
      auth = requirePortalAuth(ctx);
    } catch (err) {
      if (err instanceof OpError && err.status === 401) return { ok: true as const, data: null };
      throw err;
    }
    let currency: string | undefined;
    if (input.token) {
      const inv = findInvoiceByToken(ctx, input.token);
      // Another client's invoice (a share link opened while signed in as someone else): nothing.
      if (
        !inv ||
        inv.clientSourceId !== auth.client.sourceId ||
        isInvoiceDraft(inv) ||
        !isInvoicePayable(inv)
      )
        return { ok: true as const, data: null };
      currency = currencyOf(ctx, inv);
    }
    const card = usableMethod(ctx, auth, currency);
    if (!card) return { ok: true as const, data: null };
    const dto = savedCardDto(card);
    return {
      ok: true as const,
      data: { kind: dto.kind, brand: dto.brand, last4: dto.last4, label: dto.label },
    };
  },
});

/** POST /api/portal/pay-saved: pays one of the signed-in client's invoices with their saved method. */
export const portalPaySaved = defineOp({
  access: "public",
  input: PortalSavedPayInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-pay-saved", 10);
    // A co-worker limited to invoices and estimates doesn't pay in the portal (#555).
    const auth = requireFullPortalAccess(ctx);
    const { client, session } = auth;
    if (auth.role !== "holder")
      throw new OpError(403, "Only the account holder can pay with the saved payment method.", {
        code: "not_account_holder",
      });
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", { code: "payment_unavailable" });
    const items = [{ token: input.token, amount: input.amount }];
    // Checked before queueing (404 for another client's invoice, the amount's rules), so a bad
    // request never waits behind another.
    const [first] = allocate(ctx, client.sourceId, items);
    return oneAtATime(first.inv.sourceId, async () => {
      // Read again: a click queued before this one may have paid it or started a charge.
      const [{ inv, amountMinor }] = allocate(ctx, client.sourceId, items);
      const currency = currencyOf(ctx, inv);
      assertStripeCurrency(ctx, stripe, currency);
      const card = usableMethod(ctx, auth, currency);
      if (!card)
        throw new OpError(409, "There's no saved payment method that can pay this invoice.", {
          code: "no_saved_method",
        });
      try {
        await closeClientCheckout(ctx, stripe, inv);
      } catch (err) {
        if (err instanceof OpError && err.details?.code === "paid_online")
          throw new OpError(409, "A payment was just recorded. Refresh the page to see it.", {
            code: "payment_recorded",
          });
        throw new OpError(409, "Online payment couldn't be started. Please try again.", {
          code: "payment_in_progress",
        });
      }
      const actor: SavedChargeActor = {
        chargedBy: `${session.email} (client portal)`.slice(0, 100),
        source: "client-portal",
        fields: { clientSourceId: client.sourceId, portalEmail: session.email },
        keyPrefix: "freshbos-portal-saved",
        scaMessage: "Your bank wants you to confirm this payment.",
      };
      const res = await chargeSavedMethod(
        ctx,
        stripe,
        inv,
        formatCurrencyMinor(amountMinor, currency),
        input.requestId,
        actor,
      );
      const { status, card: method, amount } = res.data;
      // Only what the page needs: never Stripe's ids or its own decline text (the page translates).
      return { ok: true as const, data: { status, method, amount, currencyCode: currency } };
    });
  },
});

export const clientPortalSavedPayOps = {
  "portal.savedPayInfo": portalSavedPayInfo,
  "portal.paySaved": portalPaySaved,
} as const;
