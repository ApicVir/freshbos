/**
 * The status shown for an online payment (Online Payments page). A refund recorded against a
 * Stripe or PayPal order sets its status to `refunded` or `partially_refunded` and keeps what was
 * given back in `raw_json.refunded_amount` (src/server/payments/refunds.ts). FreshBooks lists a
 * partly refunded payment as partially refunded, with the refund, not as refunded in full.
 */
export const ONLINE_STATUSES = [
  "All",
  "Succeeded",
  "Declined",
  "Pending",
  "Partially Refunded",
  "Refunded",
] as const;
export type OnlineStatus = Exclude<(typeof ONLINE_STATUSES)[number], "All"> | "Unknown";

/** Normalise a stored gateway/order status. Never invents "Paid" for unknown values. */
export function normalizeOnlineStatus(status: unknown, fallback: OnlineStatus): OnlineStatus {
  const st = String(status ?? "")
    .trim()
    .toLowerCase();
  if (!st) return fallback;
  if (["success", "succeeded", "paid", "complete", "completed", "captured", "settled"].includes(st))
    return "Succeeded";
  if (["declined", "failed", "failure", "error", "canceled", "cancelled"].includes(st))
    return "Declined";
  if (["pending", "processing", "authorized", "requires_action"].includes(st)) return "Pending";
  if (["partially_refunded", "partially refunded", "partial_refund"].includes(st))
    return "Partially Refunded";
  if (["refunded", "refund"].includes(st)) return "Refunded";
  return "Unknown";
}

/** The amount refunded on an order, from its raw JSON; null when none was recorded. */
export function refundedAmountOf(raw: Record<string, unknown> | null | undefined): string | null {
  const value = raw?.refunded_amount;
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? String(value) : null;
}
