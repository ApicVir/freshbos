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
import { formatCurrencyMinor } from "../../shared/money";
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
  | { kind: "payment"; payment: Record<string, unknown> }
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
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: Number(formatCurrencyMinor(p.amountMinor, p.currency)),
      currencyCode: p.currency,
      date: p.date,
      type: p.type,
      gateway: p.gateway,
      transactionId: p.transactionId,
      note: p.note,
    }) as Record<string, unknown>;
    return { kind: "payment", payment };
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
