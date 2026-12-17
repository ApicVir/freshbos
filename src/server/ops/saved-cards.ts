/**
 * GET / DELETE /api/clients/:sourceId/saved-card: the client's saved card for auto-bill (see
 * src/server/payments/saved-cards.ts). Removing it detaches the card from the Stripe customer too.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clients } from "../../db/schema";
import { cardLabel, clientUsesAutoBill, deleteSavedCard, getSavedCard, savedCardDto } from "../payments/saved-cards";
import { detachStripePaymentMethod } from "../stripe";
import { sessionOf } from "./domain-shared";
import { getStripeConfig, getStripeStatus } from "./public-shared";
import { defineOp, OpError } from "./types";

export const SavedCardInput = z.object({ sourceId: z.string().min(1).max(200) });

function requireClient(db: Parameters<typeof getSavedCard>[0], sourceId: string) {
  const client = db.select({ sourceId: clients.sourceId }).from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client) throw new OpError(404, "Client not found");
}

export const get = defineOp({
  access: "session",
  input: SavedCardInput,
  run: (ctx, { sourceId }) => {
    requireClient(ctx.db, sourceId);
    const card = getSavedCard(ctx.db, sourceId);
    return {
      ok: true as const,
      data: card ? savedCardDto(card) : null,
      autoBill: { enabled: clientUsesAutoBill(ctx.db, sourceId), stripeReady: getStripeStatus(ctx).ready },
    };
  },
});

export const remove = defineOp({
  access: "session",
  input: SavedCardInput,
  run: async (ctx, { sourceId }) => {
    requireClient(ctx.db, sourceId);
    const card = getSavedCard(ctx.db, sourceId);
    if (!card) throw new OpError(404, "No saved card");
    const stripe = getStripeConfig(ctx);
    if (stripe) {
      try {
        await detachStripePaymentMethod(stripe, card.paymentMethodId);
      } catch (err) {
        throw new OpError(502, err instanceof Error ? err.message : "Stripe couldn't remove the card");
      }
    }
    deleteSavedCard(ctx.db, sourceId);
    ctx.services.recordEvent("clients.card_removed", "domain-api", {
      userSourceId: sessionOf(ctx).userSourceId,
      clientSourceId: sourceId,
      card: cardLabel(card),
      stripeDetached: Boolean(stripe),
    });
    return { ok: true as const };
  },
});
