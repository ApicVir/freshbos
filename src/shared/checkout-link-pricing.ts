/**
 * The price, tax, tip and total of a checkout link payment, in minor units at the currency's scale
 * (moneyScale: cents, or thousandths for KWD). The server charges this and the checkout page shows
 * it, so the two can't drift apart (#523: the page once rounded tax through a float, a cent low).
 */
import { currencyMinor, formatCurrencyMinor, percentOfMinor, roundMinorToCurrency } from "./money";
import type { MoneyInput } from "./money";

export type CheckoutLinkTotals = {
  baseMinor: number;
  taxMinor: number;
  tipMinor: number;
  totalMinor: number;
};

/** Tax is `taxRate` percent of the price, rounded once (half away from zero) to an amount the currency holds. */
export function checkoutLinkTotalsMinor(
  price: MoneyInput,
  taxRate: MoneyInput,
  tip: MoneyInput,
  currency?: string | null,
): CheckoutLinkTotals {
  const baseMinor = roundMinorToCurrency(currencyMinor(price, currency), currency);
  const taxMinor = roundMinorToCurrency(percentOfMinor(baseMinor, taxRate), currency);
  const tipMinor = roundMinorToCurrency(currencyMinor(tip, currency), currency);
  return { baseMinor, taxMinor, tipMinor, totalMinor: baseMinor + taxMinor + tipMinor };
}

/** Minor units at the currency's scale as a number (for display): 1001 USD → 10.01, 11083 KWD → 11.083. */
export function checkoutMinorNumber(minor: number, currency?: string | null): number {
  return Number(formatCurrencyMinor(minor, currency));
}
