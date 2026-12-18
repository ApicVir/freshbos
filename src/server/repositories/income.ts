/**
 * One place for how income and expenses are measured, so the Profit and Loss
 * report, the dashboard, revenue reports and the ledger all agree.
 *
 * - Income is always net of sales tax (tax collected is a liability, not income).
 * - Accrual basis: an invoice's income is its pre-tax amount.
 * - Cash basis: a payment's income is its amount scaled by the invoice's
 *   pre-tax share (amount × net / gross), so a partial payment carries a
 *   proportional share of tax.
 * - Expenses: recoverable tax recorded on an expense is excluded from its cost; tax
 *   that isn't recoverable is part of the cost. Each tax can be set either way; a
 *   tax that isn't follows the business setting (recoverable by default).
 *
 * All arithmetic is done in integer minor units.
 */
import type { DatabaseClient } from "../../db/client";
import { fromMinor, toMinor } from "../../shared/business";
import { loadTaxRules } from "./account-mapping";
import { loadExpenseTaxSplit } from "./tax-lines";

export type IncomeInvoice = { amount: number; netAmount: number };

/** Pre-tax share of a gross amount for the given invoice (1 when the invoice has no tax). */
export function netShare(inv: IncomeInvoice | undefined): number {
  if (!inv || !(inv.amount > 0)) return 1;
  const share = inv.netAmount / inv.amount;
  return Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 1;
}

/** Accrual-basis income for an invoice: its amount excluding sales tax. */
export function invoiceIncome(inv: IncomeInvoice): number {
  return inv.netAmount;
}

/** Cash-basis income for a payment: the payment excluding its proportional share of sales tax. */
export function paymentIncome(amount: number, inv: IncomeInvoice | undefined): number {
  return fromMinor(Math.round(toMinor(amount) * netShare(inv)));
}

/** Sales tax carried by a payment (amount − paymentIncome). */
export function paymentTax(amount: number, inv: IncomeInvoice | undefined): number {
  return fromMinor(toMinor(amount) - toMinor(paymentIncome(amount, inv)));
}

/**
 * Recoverable tax per expense, in minor units: the tax on it that is claimed back. Each tax's own
 * Recoverable setting decides; a tax without one follows the business setting (`recoverableByDefault`).
 */
export function loadRecoverableExpenseTaxMinor(
  db: DatabaseClient,
  recoverableByDefault: boolean,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, split] of loadExpenseTaxSplit(db, loadTaxRules(db, recoverableByDefault)))
    out.set(id, split.recoverableMinor);
  return out;
}

/** The cost of an expense for profit and loss purposes: its amount less its recoverable tax. */
export function expenseCost(amount: number, recoverableTaxMinor: number): number {
  return fromMinor(toMinor(amount) - recoverableTaxMinor);
}
