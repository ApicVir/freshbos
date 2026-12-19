/**
 * Editing a recorded payment from the invoice (FreshBooks: "Select the payment you want to edit.
 * Edit any information as needed, and select Save"). Pure helpers for PaymentModal's edit mode.
 */
import { fromMinor, toMinor } from "../../shared/business";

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

/** The PUT body for an edited payment: notes only for an online payment, else every field. */
export function paymentEditBody(
  payment: EditablePayment,
  values: { amount: string; date: string; type: string; notes: string },
): Record<string, unknown> {
  if (isNotesOnlyPayment(payment)) return { note: values.notes };
  return {
    amount: Number(values.amount).toFixed(2),
    date: values.date,
    type: values.type,
    note: values.notes,
  };
}
