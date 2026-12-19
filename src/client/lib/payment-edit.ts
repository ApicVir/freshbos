/**
 * Editing a recorded payment from the invoice (FreshBooks: "Select the payment you want to edit.
 * Edit any information as needed, and select Save"). Pure helpers for PaymentModal's edit mode.
 */
import { fromMinor, toMinor } from "../../shared/business";
import { changedFields } from "./changed-fields";

/** A recorded payment, as the invoice's payments table has it. */
export type EditablePayment = {
  sourceId: string;
  amount?: string | number | null;
  date?: string | null;
  type?: string | null;
  note?: string | null;
  gateway?: string | null;
  fromCredit?: unknown;
};

/** A payment taken online (Stripe, PayPal): only its notes change. Credit applied isn't one. */
export function isNotesOnlyPayment(p: Pick<EditablePayment, "gateway" | "fromCredit">): boolean {
  if (p.fromCredit) return false;
  return Boolean(String(p.gateway ?? "").trim());
}

/** What was owed before this payment: the balance an edited amount is checked against. */
export function owedBeforePayment(invoiceOutstanding: number, payment: EditablePayment): number {
  return fromMinor(toMinor(invoiceOutstanding) + toMinor(Number(payment.amount ?? 0)));
}

/**
 * The PUT body for an edited payment: what changed on the form (notes only for an online payment).
 * Fields left as they were aren't sent, so values the invoice page loaded before someone else's
 * edit don't overwrite it (#427). Empty when nothing changed.
 */
export function paymentEditBody(
  payment: EditablePayment,
  values: { amount: string; date: string; type: string; notes: string },
): Record<string, unknown> {
  const before = {
    amount: Number(payment.amount ?? 0).toFixed(2),
    date: String(payment.date ?? "").slice(0, 10),
    type: payment.type || "Bank Transfer",
    note: payment.note ?? "",
  };
  if (isNotesOnlyPayment(payment)) return changedFields(before, { note: values.notes });
  return changedFields(before, {
    amount: Number(values.amount).toFixed(2),
    date: values.date,
    type: values.type,
    note: values.notes,
  });
}
