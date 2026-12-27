import { and, eq, or, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { onlinePaymentOrders, otherIncomes } from "../../db/schema";
import { CARD_ROUNDING_CATEGORY, TIPS_CATEGORY } from "../../shared/other-income-categories";
import { isRecord } from "../app-helpers";

export const EXTRA_KINDS = [
  { category: CARD_ROUNDING_CATEGORY, key: "card_rounding", label: "Card Rounding" },
  { category: TIPS_CATEGORY, key: "tip", label: "Tips" },
] as const;
export type ExtraKind = (typeof EXTRA_KINDS)[number];

/** Refunds and reports follow the charge even after a category or note edit. */
export function loadChargeIncome(db: DatabaseClient) {
  const rows = db
    .select()
    .from(otherIncomes)
    .where(
      or(
        eq(otherIncomes.categoryName, TIPS_CATEGORY),
        eq(otherIncomes.categoryName, CARD_ROUNDING_CATEGORY),
        sql`case when json_valid(${otherIncomes.rawJson}) then json_extract(${otherIncomes.rawJson}, '$.tip.transaction_id') end is not null`,
      ),
    )
    .all()
    .filter((r) => r.visibilityState !== 1);

  return (order: typeof onlinePaymentOrders.$inferSelect, kind: ExtraKind) => {
    const tx = order.chargeId;
    if (!tx) return null;
    // A charge can pay several invoices. Prefer the explicit link over a copied note.
    const linked = rows.find((r) => {
      const meta = isRecord(r.rawJson) ? r.rawJson[kind.key] : null;
      return (
        isRecord(meta) &&
        meta.transaction_id === tx &&
        (!order.invoiceSourceId ||
          !meta.invoice_source_id ||
          meta.invoice_source_id === order.invoiceSourceId)
      );
    });
    return (
      linked ??
      rows.find(
        (r) =>
          r.categoryName === kind.category &&
          (r.note ?? "").endsWith(` ${tx})`) &&
          !(
            isRecord(r.rawJson) &&
            [r.rawJson.tip, r.rawJson.card_rounding].some((m) => isRecord(m) && m.transaction_id)
          ),
      ) ??
      null
    );
  };
}

/** Before tips stored a charge id, only the generated note named it. Keep the link on edit. */
export function onlineTip(db: DatabaseClient, income: Record<string, unknown>) {
  const tip = isRecord(income.rawJson) ? income.rawJson.tip : null;
  if (isRecord(tip) && tip.transaction_id && tip.gateway) return tip;
  if (income.categoryName !== TIPS_CATEGORY || typeof income.note !== "string") return null;
  const match = /^Tip with invoice .+ \((Stripe|PayPal) ([^() ]+)\)$/.exec(income.note);
  if (!match) return null;
  const [, gateway, transaction_id] = match;
  const order = db
    .select()
    .from(onlinePaymentOrders)
    .where(
      and(
        eq(onlinePaymentOrders.chargeId, transaction_id),
        eq(onlinePaymentOrders.gateway, gateway),
      ),
    )
    .get();
  if (!order || loadChargeIncome(db)(order, EXTRA_KINDS[1])?.sourceId !== income.sourceId)
    return null;
  return {
    ...(isRecord(tip) ? tip : {}),
    gateway,
    transaction_id,
    invoice_source_id: order.invoiceSourceId,
  };
}
