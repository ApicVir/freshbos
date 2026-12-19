/**
 * Money that actually arrived is never dropped. A Stripe or PayPal payment (webhook, Checkout
 * reconcile, AutoPay) can complete for an invoice that can no longer take it: deleted after the
 * checkout started, or charged in another currency. Recording it on that invoice is refused
 * (#231), and refusing the webhook would only make the provider retry forever. So the payment is
 * kept as the client's credit (an Overpayment credit with no invoice: Dr Cash / Cr Client Credits),
 * in the currency it was paid in, and the owner is told. The caller's once-only event marker, in the
 * same transaction, keeps a retried webhook from recording it twice.
 */
import type { DatabaseClient } from "../../db/client";
import type { invoices } from "../../db/schema";
import { stripeChargeStepMinor } from "../../shared/gateway-amounts";
import { currencyMinor, formatCurrencyMinor } from "../../shared/money";
import {
  createTypedResource,
  paymentLinkProblem,
  recordClientCreditOnAccount,
} from "../repositories/resources";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type GatewayInvoicePayment = {
  inv: typeof invoices.$inferSelect;
  /** At the currency's scale (moneyScale: cents, or thousandths for KWD). */
  amountMinor: number;
  currency: string;
  date: string;
  type: string;
  gateway: "Stripe" | "PayPal";
  transactionId: string;
  note: string;
};

export type GatewayPaymentResult =
  | {
      kind: "payment";
      payment: Record<string, unknown>;
      /** The Card Rounding income for what a Stripe charge was above the balance, if any (#523). */
      rounding?: Record<string, unknown>;
    }
  | { kind: "credit"; credit: Record<string, unknown>; reason: string };

/** The event the owner's "a payment became credit" notification is sent from. */
export const UNAPPLIED_PAYMENT_EVENT = "payments.recorded_as_credit";

/** Records a gateway payment on its invoice, or as the client's credit when the invoice can't take it. */
export function recordGatewayInvoicePayment(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  p: GatewayInvoicePayment,
): GatewayPaymentResult {
  const { inv } = p;
  const reason = paymentLinkProblem(db, {
    invoiceSourceId: inv.sourceId,
    clientSourceId: inv.clientSourceId,
    currency: p.currency,
  });
  if (!reason) {
    const roundingMinor = cardRoundingMinor(p);
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: Number(formatCurrencyMinor(p.amountMinor - roundingMinor, p.currency)),
      currencyCode: p.currency,
      date: p.date,
      type: p.type,
      gateway: p.gateway,
      transactionId: p.transactionId,
      note: p.note,
    }) as Record<string, unknown>;
    if (roundingMinor <= 0) return { kind: "payment", payment };
    const rounding = recordCardRounding(db, {
      inv,
      amountMinor: roundingMinor,
      currency: p.currency,
      date: p.date,
      transactionId: p.transactionId,
    });
    return { kind: "payment", payment, rounding };
  }

  const number = inv.invoiceNumber || inv.sourceId;
  const deleted = (inv.visibilityState ?? 0) === 1;
  const credit = recordClientCreditOnAccount(db, {
    clientSourceId: inv.clientSourceId ?? null,
    currency: p.currency,
    amountMinor: p.amountMinor,
    date: p.date,
    description: `${p.gateway} payment for ${deleted ? "deleted " : ""}invoice #${number} (${p.transactionId})`,
    extra: {
      unapplied_payment: {
        gateway: p.gateway,
        transaction_id: p.transactionId,
        invoice_source_id: inv.sourceId,
        invoice_number: number,
        reason,
      },
    },
  });
  recordEvent(UNAPPLIED_PAYMENT_EVENT, source, {
    creditNoteSourceId: String(credit.sourceId),
    invoiceSourceId: inv.sourceId,
    invoiceNumber: number,
    invoiceDeleted: deleted,
    clientSourceId: inv.clientSourceId,
    organization: inv.organization,
    amount: formatCurrencyMinor(p.amountMinor, p.currency),
    currencyCode: p.currency.toUpperCase(),
    gateway: p.gateway,
    transactionId: p.transactionId,
    reason,
  });
  return { kind: "credit", credit, reason };
}

/**
 * What a Stripe payment is above the invoice's balance only because Stripe charges this currency in
 * steps (KWD in 0.010s, JPY in whole yen): a full payment of a KWD 24.695 balance is charged 24.700.
 * Less than one step, and only above the balance; 0 otherwise (a real overpayment stays the client's
 * credit, as before).
 */
function cardRoundingMinor(p: GatewayInvoicePayment): number {
  if (p.gateway !== "Stripe") return 0;
  const step = stripeChargeStepMinor(p.currency);
  if (step === 1) return 0;
  const { inv } = p;
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" && Number.isFinite(Number(inv.outstanding))
      ? currencyMinor(inv.outstanding, p.currency)
      : currencyMinor(inv.amount, p.currency) - currencyMinor(inv.paidAmount ?? 0, p.currency);
  const extra = p.amountMinor - outstanding;
  return outstanding > 0 && extra > 0 && extra < step ? extra : 0;
}

/**
 * The few fils (or the fraction of a yen) a card charge was above what it paid, because Stripe can't
 * charge the exact amount (#523). Money that arrived is never dropped and never becomes a credit too
 * small to use: it is Other Income in the Card Rounding category (Dr Cash / Cr Other Income), so the
 * invoice closes exactly and the books match the charge. Returns the income record.
 */
export function recordCardRounding(
  db: DatabaseClient,
  input: {
    inv: Pick<
      typeof invoices.$inferSelect,
      "sourceId" | "invoiceNumber" | "organization" | "firstName" | "lastName"
    >;
    amountMinor: number;
    currency: string;
    date: string;
    transactionId: string;
  },
): Record<string, unknown> {
  const { inv } = input;
  return createTypedResource(db, "otherIncomes", {
    categoryName: CARD_ROUNDING_CATEGORY,
    paymentType: "Credit Card",
    sourceName:
      inv.organization || [inv.firstName, inv.lastName].filter(Boolean).join(" ") || "Client",
    date: input.date,
    amount: formatCurrencyMinor(input.amountMinor, input.currency),
    currencyCode: input.currency,
    note: `Card rounding on invoice ${inv.invoiceNumber ?? inv.sourceId}: Stripe charges ${input.currency.toUpperCase()} in larger steps than the balance (Stripe ${input.transactionId})`,
  }) as Record<string, unknown>;
}

/** The Other Income category card rounding is recorded in (#523). */
export const CARD_ROUNDING_CATEGORY = "Card Rounding";
