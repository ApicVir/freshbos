/**
 * Saved-method charges whose outcome Freshbos never heard (#659): Stripe didn't answer the charge
 * (staff, the portal or AutoPay were told it's "not known yet" whether it went through), and its
 * webhook never came, so the invoice would stay pending forever: no pay link, no Charge Card, no
 * Retry payment.
 *
 * The alarm looks at each one again after a while:
 * - No PaymentIntent known (the answer was lost): Stripe is searched for the charge by its metadata
 *   (the request id, or AutoPay's invoice and attempt). Found, it is handled as its webhook would
 *   be: succeeded is recorded, a failure reopens the invoice, processing keeps waiting with its id.
 *   An attempt that never took money (requires_*) is canceled first, so it can't later. Not found
 *   after an hour (Stripe's search lags by about a minute), Stripe never got the request: the
 *   pending state is cleared and the owner is told.
 * - A PaymentIntent known: it is read back, and settled the same way when its webhook was missed.
 *
 * Owners and admins can also do it now from Charge Card ("Check with Stripe"), after checking the
 * payment in Stripe: the same look, without waiting.
 */
import { eq, sql } from "drizzle-orm";
import { invoices } from "../../db/schema";
import { isRecord } from "../app-helpers";
import type { IntentRecorder } from "../ops/stripe";
import { paymentIntentEvent } from "../ops/stripe";
import {
  cancelStripePaymentIntent,
  getStripePaymentIntentFull,
  searchStripePaymentIntents,
} from "../stripe";
import type { StripeConfig } from "../stripe";
import { PORTAL_SAVED_KIND } from "./portal-saved-multi";
import {
  autoBillStateOf,
  cardChargeStateOf,
  setAutoBillState,
  setCardChargeState,
} from "./saved-cards";

/** First look at a charge left pending, if its webhook hasn't settled it by then. */
export const SAVED_CHARGE_FIRST_CHECK_MS = 15 * 60 * 1000;
/** Not found in Stripe this long after it started: Stripe never got it (its search lags ~1 minute). */
export const SAVED_CHARGE_GIVE_UP_MS = 60 * 60 * 1000;
/** A charge still processing (a bank debit) is looked at again this often. */
const RECHECK_MS = 6 * 60 * 60 * 1000;
const BATCH = 10;

const PENDING = sql`(json_extract(${invoices.rawJson}, '$.card_charge.status') = 'pending' OR json_extract(${invoices.rawJson}, '$.autobill.status') = 'pending')`;

type Pending = {
  kind: "card_charge" | "autobill";
  startedAt: number;
  checkAt: number;
  paymentIntentId: string | null;
};

function pendingOf(inv: { rawJson: unknown }): Pending | null {
  const card = cardChargeStateOf(inv);
  if (card?.status === "pending") {
    const startedAt = Date.parse(card.at) || 0;
    const raw = card as unknown as { checkAt?: number };
    return {
      kind: "card_charge",
      startedAt,
      checkAt: raw.checkAt ?? startedAt + SAVED_CHARGE_FIRST_CHECK_MS,
      paymentIntentId: card.paymentIntentId,
    };
  }
  const auto = autoBillStateOf(inv);
  if (auto?.status === "pending") {
    const startedAt = Date.parse(auto.at) || 0;
    const raw = auto as unknown as { checkAt?: number };
    return {
      kind: "autobill",
      startedAt,
      checkAt: raw.checkAt ?? startedAt + SAVED_CHARGE_FIRST_CHECK_MS,
      paymentIntentId: auto.paymentIntentId ?? null,
    };
  }
  return null;
}

/** When the next pending saved charge is due a look (epoch ms), or null. */
export function savedChargesPendingAt(db: IntentRecorder["db"], now = Date.now()): number | null {
  const rows = db.select({ rawJson: invoices.rawJson }).from(invoices).where(PENDING).all();
  let next: number | null = null;
  for (const row of rows) {
    const p = pendingOf(row);
    if (p) next = next === null ? p.checkAt : Math.min(next, p.checkAt);
  }
  return next === null ? null : Math.max(next, now);
}

/** Alarm step: settles the pending saved charges that are due. Returns when to run next. Never throws. */
export async function runSavedChargeReconcileStep(
  deps: IntentRecorder & { stripe: StripeConfig | null },
  opts: { now?: number } = {},
): Promise<number | null> {
  const { db, stripe } = deps;
  if (!stripe) return null;
  const now = opts.now ?? Date.now();
  try {
    const rows = db
      .select({ sourceId: invoices.sourceId, rawJson: invoices.rawJson })
      .from(invoices)
      .where(PENDING)
      .all();
    const due = rows.filter((r) => (pendingOf(r)?.checkAt ?? Infinity) <= now).slice(0, BATCH);
    for (const row of due) {
      try {
        await reconcileSavedCharge(deps, stripe, row.sourceId, { now });
      } catch (err) {
        // Stripe couldn't be asked: look again later.
        later(db, row.sourceId, now + SAVED_CHARGE_FIRST_CHECK_MS);
        deps.services.recordEvent("invoice.saved_charge_reconcile_failed", "stripe-reconcile", {
          invoiceSourceId: row.sourceId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
      }
    }
    return savedChargesPendingAt(db, now);
  } catch (err) {
    console.error("[Freshbos] Checking saved-method charges failed", err);
    return null;
  }
}

export type SavedChargeOutcome =
  /** Nothing pending on the invoice. */
  | "none"
  /** It went through: recorded now (or before). */
  | "recorded"
  /** Still going through (a bank debit): it stays pending. */
  | "processing"
  /** It didn't take money (declined, canceled, or Stripe never got it): the invoice can be paid. */
  | "cleared"
  /** Not known yet (Stripe's search may not show it yet): looked at again later. */
  | "waiting";

/**
 * Looks at the invoice's pending saved charge in Stripe and settles it. `force` (an owner who
 * checked Stripe): a charge Stripe has no record of is cleared now rather than after an hour.
 */
export async function reconcileSavedCharge(
  deps: IntentRecorder,
  stripe: StripeConfig,
  invoiceSourceId: string,
  opts: { now?: number; force?: boolean } = {},
): Promise<SavedChargeOutcome> {
  const { db } = deps;
  const now = opts.now ?? Date.now();
  const load = () => db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  const inv = load();
  const pending = inv ? pendingOf(inv) : null;
  if (!inv || !pending) return "none";

  let intent: Record<string, any> | null = null;
  if (pending.paymentIntentId) {
    intent = await getStripePaymentIntentFull(stripe, pending.paymentIntentId);
  } else {
    const found = await searchStripePaymentIntents(stripe, searchQuery(inv, pending));
    // The most advanced attempt: one that took money wins over one that didn't.
    const rank = (s: string) =>
      s === "succeeded" ? 3 : s === "processing" || s === "requires_capture" ? 2 : 1;
    intent =
      found
        .filter((pi) => isRecord(pi.metadata) && pi.metadata.invoice_source_id === inv.sourceId)
        .sort((a, b) => rank(String(b.status)) - rank(String(a.status)))[0] ??
      // Several invoices in one portal charge: invoice_source_id isn't in its metadata.
      found.find(
        (pi) => isRecord(pi.metadata) && pi.metadata.freshbos_kind === PORTAL_SAVED_KIND,
      ) ??
      null;
    if (intent?.id)
      intent = (await getStripePaymentIntentFull(stripe, String(intent.id))) ?? intent;
  }

  if (!intent) {
    if (!opts.force && now - pending.startedAt < SAVED_CHARGE_GIVE_UP_MS) {
      later(db, invoiceSourceId, now + SAVED_CHARGE_FIRST_CHECK_MS);
      return "waiting";
    }
    // Stripe never got it: nothing was charged.
    release(
      deps,
      inv.sourceId,
      pending,
      "Stripe has no record of this charge, so nothing was charged.",
    );
    return "cleared";
  }

  let status = String(intent.status ?? "");
  if (
    status === "requires_payment_method" ||
    status === "requires_confirmation" ||
    status === "requires_action"
  ) {
    // Never took money: canceled so it can't later, then the invoice reopens.
    status = await cancelStripePaymentIntent(
      stripe,
      String(intent.id),
      `freshbos-reconcile-cancel-${intent.id}`,
    );
    intent = { ...intent, status };
  }
  if (status === "succeeded") {
    await paymentIntentEvent(deps, stripe, "payment_intent.succeeded", "", intent);
    // Recorded now, or before: whatever is left pending for it is done with.
    const after = load();
    const left = after ? pendingOf(after) : null;
    if (left && left.kind === pending.kind && !left.paymentIntentId)
      release(deps, inv.sourceId, pending, null);
    return "recorded";
  }
  if (status === "processing" || status === "requires_capture") {
    keepWaiting(db, inv.sourceId, pending, String(intent.id), now + RECHECK_MS);
    return "processing";
  }
  // Canceled, or failed: the invoice reopens (AutoPay's rules: retry, or declined).
  if (
    pending.kind === "autobill" &&
    isRecord(intent.metadata) &&
    intent.metadata.freshbos_kind === "autobill"
  ) {
    await paymentIntentEvent(deps, stripe, "payment_intent.payment_failed", "", {
      ...intent,
      last_payment_error: intent.last_payment_error ?? { message: "The payment was canceled" },
    });
  }
  const after = load();
  if (after && pendingOf(after))
    release(deps, inv.sourceId, pending, "The charge didn't go through.");
  return "cleared";
}

function searchQuery(inv: { sourceId: string; rawJson: unknown }, pending: Pending): string {
  const esc = (v: string) => v.replaceAll("'", String.raw`\'`);
  if (pending.kind === "card_charge") {
    const state = cardChargeStateOf(inv)!;
    return `metadata['request_id']:'${esc(state.requestId)}'`;
  }
  const attempt = Math.max(1, autoBillStateOf(inv)?.attempt ?? 1);
  return `metadata['invoice_source_id']:'${esc(inv.sourceId)}' AND metadata['autobill_attempt']:'${attempt}'`;
}

/** Looked at again at `at`. */
function later(db: IntentRecorder["db"], invoiceSourceId: string, at: number) {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  const key = cardChargeStateOf(inv)?.status === "pending" ? "card_charge" : "autobill";
  if (!isRecord(raw[key])) return;
  raw[key] = { ...(raw[key] as Record<string, unknown>), checkAt: at };
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

function keepWaiting(
  db: IntentRecorder["db"],
  invoiceSourceId: string,
  pending: Pending,
  paymentIntentId: string,
  at: number,
) {
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
  const key = pending.kind;
  if (!isRecord(raw[key])) return;
  raw[key] = { ...(raw[key] as Record<string, unknown>), paymentIntentId, checkAt: at };
  db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, invoiceSourceId)).run();
}

function release(
  deps: IntentRecorder,
  invoiceSourceId: string,
  pending: Pending,
  message: string | null,
) {
  if (pending.kind === "card_charge") setCardChargeState(deps.db, invoiceSourceId, null);
  else
    setAutoBillState(deps.db, invoiceSourceId, {
      status: "failed",
      paymentIntentId: null,
      message: message ?? "The charge didn't go through.",
    });
  if (message)
    deps.services.recordEvent("invoice.saved_charge_cleared", "stripe-reconcile", {
      invoiceSourceId,
      kind: pending.kind,
      message,
    });
}
