/**
 * Expense tax math, shared by the New/Edit Expense form and the expense quick-edit drawer so both
 * give the same numbers. An expense keeps up to two taxes. A tax with a rate is calculated from
 * the pre-tax subtotal; a tax without a rate is a fixed amount (as typed from the receipt). A
 * compound tax beside a primary tax is charged on the subtotal plus the primary tax
 * (taxesOnAmountMinor in document-math).
 *
 * All sums are done in integer cents so the subtotal plus the taxes always equals the total.
 */
import { fromMinor, toMinor } from "./business";
import { lineCompounding, taxesOnAmountMinor } from "./document-math";

export type ExpenseTaxLine = {
  name?: string | null;
  /** The rate in percent ("8.5"); empty, null or 0 means a fixed amount. */
  percent?: string | number | null;
  /** The tax amount ("8.50"). */
  amount?: string | number | null;
};

/** The line with its tax amount as a 2-decimal string. */
export type ExpenseTaxResult<T extends ExpenseTaxLine> = T & { amount: string };

type IsCompound = (taxName: string) => boolean;
const noCompound: IsCompound = () => false;

function rateOf(t: ExpenseTaxLine): number {
  const n = Number(t.percent ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function cents(v: string | number | null | undefined): number {
  return toMinor(v ?? 0);
}

function fixed(minor: number): string {
  return fromMinor(minor).toFixed(2);
}

/** Each tax's amount on `subtotalMinor`: from its rate, or its own amount when it has none. */
function amountsOn(
  subtotalMinor: number,
  taxes: readonly ExpenseTaxLine[],
  isCompound: IsCompound,
): number[] {
  const byRate = taxesOnAmountMinor(
    subtotalMinor,
    taxes.map((t) => ({ name: t.name, percent: t.percent })),
    isCompound,
  );
  return taxes.map((t, i) => (rateOf(t) > 0 ? byRate[i] : cents(t.amount)));
}

/**
 * The taxes on a pre-tax subtotal (the full form, where the amount typed is the subtotal): each tax
 * with a rate is recalculated from the subtotal; a tax without a rate keeps its amount as given
 * (a typed string is left alone, so a half-typed "1," isn't rewritten).
 */
export function expenseTaxesOnSubtotal<T extends ExpenseTaxLine>(
  subtotal: string | number | null | undefined,
  taxes: readonly T[],
  isCompound: IsCompound = noCompound,
): Array<ExpenseTaxResult<T>> {
  const minor = amountsOn(cents(subtotal), taxes, isCompound);
  return taxes.map((t, i) => ({
    ...t,
    amount:
      rateOf(t) > 0
        ? fixed(minor[i])
        : typeof t.amount === "string"
          ? t.amount
          : fixed(cents(t.amount)),
  }));
}

/** The tax and the total of a subtotal plus taxes whose amounts are already known. */
export function expenseTotals(
  subtotal: string | number | null | undefined,
  taxes: readonly ExpenseTaxLine[],
): { subtotal: string; tax: string; total: string } {
  const taxMinor = taxes.reduce((sum, t) => sum + cents(t.amount), 0);
  const subMinor = cents(subtotal);
  return { subtotal: fixed(subMinor), tax: fixed(taxMinor), total: fixed(subMinor + taxMinor) };
}

/**
 * Splits a total that includes tax (the drawer, where the amount typed is the total paid) into its
 * subtotal and taxes. Fixed-amount taxes are taken off first; the rest is divided by the gross-up
 * factor of the rates (1 + r1 + r2, or (1 + r1)(1 + r2) when one compounds), so 217.00 at 8.5%
 * gives a subtotal of 200.00 and tax of 17.00. The subtotal absorbs any rounding cent, so
 * subtotal + taxes = total exactly. The subtotal is negative when fixed taxes are more than the
 * total: the caller should refuse that.
 */
export function splitExpenseTotal<T extends ExpenseTaxLine>(
  total: string | number | null | undefined,
  taxes: readonly T[],
  isCompound: IsCompound = noCompound,
): { subtotal: string; tax: string; total: string; taxes: Array<ExpenseTaxResult<T>> } {
  const totalMinor = cents(total);
  const fixedMinor = taxes.reduce((sum, t) => (rateOf(t) > 0 ? sum : sum + cents(t.amount)), 0);
  const rates = taxes.map((t) => rateOf(t) / 100);
  const { compounded, swap } = lineCompounding(
    { taxName1: taxes[0]?.name, taxName2: taxes[1]?.name },
    isCompound,
  );
  if (compounded && taxes.length === 2 && rates[0] > 0 && rates[1] > 0) {
    // The compound tax is backed out of the total first, then the primary tax out of what's left,
    // the same way the API splits it (expenseAmounts in resources.ts), so a tax-included total
    // gives the same cents on every path (#315).
    const compoundAt = swap ? 0 : 1;
    const primaryAt = 1 - compoundAt;
    const backOut = (minor: number, percent: number) =>
      Math.round((minor * percent) / (100 + percent));
    const minor = [0, 0];
    minor[compoundAt] = backOut(totalMinor, rateOf(taxes[compoundAt]));
    minor[primaryAt] = backOut(totalMinor - minor[compoundAt], rateOf(taxes[primaryAt]));
    const taxMinor = minor[0] + minor[1];
    return {
      subtotal: fixed(totalMinor - taxMinor),
      tax: fixed(taxMinor),
      total: fixed(totalMinor),
      taxes: taxes.map((t, i) => ({ ...t, amount: fixed(minor[i]) })),
    };
  }
  const factor =
    compounded && taxes.length === 2
      ? (1 + rates[0]) * (1 + rates[1])
      : 1 + rates.reduce((a, b) => a + b, 0);
  const baseMinor = Math.round((totalMinor - fixedMinor) / factor);
  const minor = amountsOn(baseMinor, taxes, isCompound);
  const taxMinor = minor.reduce((a, b) => a + b, 0);
  return {
    subtotal: fixed(totalMinor - taxMinor),
    tax: fixed(taxMinor),
    total: fixed(totalMinor),
    taxes: taxes.map((t, i) => ({ ...t, amount: fixed(minor[i]) })),
  };
}

/**
 * The expense form's taxes for the amount typed in: with `includesTax` the amount is the total
 * from the receipt and the taxes are backed out of it (FreshBooks' "amount includes tax");
 * otherwise it's the pre-tax subtotal and the taxes go on top.
 */
export function expenseTaxesForEntry<T extends ExpenseTaxLine>(
  entered: string | number | null | undefined,
  taxes: readonly T[],
  includesTax: boolean,
  isCompound: IsCompound = noCompound,
): Array<ExpenseTaxResult<T>> {
  if (!(cents(entered) > 0)) return taxes.map((t) => ({ ...t, amount: String(t.amount ?? "") }));
  return includesTax
    ? splitExpenseTotal(entered, taxes, isCompound).taxes
    : expenseTaxesOnSubtotal(entered, taxes, isCompound);
}

/**
 * Subtotal, tax and total for the amount typed in and taxes whose amounts are known: the amount is
 * the total when `includesTax` (the subtotal is what's left after tax), else the subtotal.
 */
export function expenseEntryTotals(
  entered: string | number | null | undefined,
  taxes: readonly ExpenseTaxLine[],
  includesTax: boolean,
): { subtotal: string; tax: string; total: string } {
  if (!includesTax) return expenseTotals(entered, taxes);
  const taxMinor = taxes.reduce((sum, t) => sum + cents(t.amount), 0);
  const totalMinor = cents(entered);
  return { subtotal: fixed(totalMinor - taxMinor), tax: fixed(taxMinor), total: fixed(totalMinor) };
}
