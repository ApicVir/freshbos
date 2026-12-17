/**
 * Saved cards for auto-bill (FreshBooks AutoPay).
 *
 * A client's card is saved when they pay one of their invoices through Stripe Checkout while one of
 * their recurring templates has auto-bill on (src/server/ops/public.ts asks Checkout to save it; the
 * webhook in src/server/ops/stripe.ts stores it). The card stays in Stripe: Freshbos keeps Stripe's
 * customer and card IDs, the brand, last 4 and expiry, one card per client.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clientPaymentMethods, recurringProfiles } from "../../db/schema";
import type { SavedCardDetails } from "../stripe";

export type SavedCardRow = typeof clientPaymentMethods.$inferSelect;

export function getSavedCard(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): SavedCardRow | null {
  if (!clientSourceId) return null;
  return (
    db
      .select()
      .from(clientPaymentMethods)
      .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
      .get() ?? null
  );
}

/** Saves (or replaces) the client's card. */
export function storeSavedCard(
  db: DatabaseClient,
  clientSourceId: string,
  card: SavedCardDetails,
): void {
  const now = new Date().toISOString();
  const values = {
    provider: "stripe",
    customerId: card.customerId,
    paymentMethodId: card.paymentMethodId,
    brand: card.brand,
    last4: card.last4,
    expMonth: card.expMonth,
    expYear: card.expYear,
    updatedAt: now,
  };
  db.insert(clientPaymentMethods)
    .values({ clientSourceId, createdAt: now, ...values })
    .onConflictDoUpdate({
      target: clientPaymentMethods.clientSourceId,
      set: { ...values, createdAt: now },
    })
    .run();
}

export function deleteSavedCard(db: DatabaseClient, clientSourceId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.clientSourceId, clientSourceId))
    .run();
}

/** Forgets a card that was removed in Stripe (payment_method.detached). */
export function forgetPaymentMethod(db: DatabaseClient, paymentMethodId: string): void {
  db.delete(clientPaymentMethods)
    .where(eq(clientPaymentMethods.paymentMethodId, paymentMethodId))
    .run();
}

export function savedCardDto(row: SavedCardRow) {
  return {
    brand: row.brand ?? "card",
    last4: row.last4 ?? "",
    expMonth: row.expMonth,
    expYear: row.expYear,
    savedAt: row.updatedAt,
  };
}

/** "Visa ending 4242". */
export function cardLabel(row: Pick<SavedCardRow, "brand" | "last4">): string {
  const brand = row.brand ? row.brand.charAt(0).toUpperCase() + row.brand.slice(1) : "Card";
  return row.last4 ? `${brand} ending ${row.last4}` : brand;
}

/**
 * Whether Checkout should save this client's card: one of their recurring templates has auto-bill on
 * (active or paused, not completed or deleted).
 */
export function clientUsesAutoBill(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): boolean {
  if (!clientSourceId) return false;
  return db
    .select()
    .from(recurringProfiles)
    .where(
      and(
        eq(recurringProfiles.clientSourceId, clientSourceId),
        eq(recurringProfiles.autoBill, true),
      ),
    )
    .all()
    .some(
      (p) => (p.visibilityState ?? 0) === 0 && (p.status ?? "active").toLowerCase() !== "completed",
    );
}
