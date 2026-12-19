/**
 * How each payment gateway wants an amount written, per currency, in one place. Freshbos keeps
 * amounts as decimals; Stripe takes an integer in the currency's "minor unit" and PayPal a decimal
 * string, and both have currencies that break the ISO 4217 rules.
 *
 * Stripe (https://docs.stripe.com/currencies):
 * - Zero-decimal currencies: the amount is the charge, not ×100 (500 JPY → `500`).
 * - Special cases: ISK and UGX "transitioned to a zero-decimal currency, but backwards
 *   compatibility requires you to represent it as a two-decimal value, where the decimal amount is
 *   always `00`" (5 UGX → `500`), and fractions can't be charged. So they are NOT in the
 *   zero-decimal set, and are rounded to whole units before ×100.
 * - Three-decimal currencies (BHD, JOD, KWD, OMR, TND): ×1000, and the last digit must be 0
 *   (5.124 KWD is charged as `5120`).
 * - HUF and TWD are two-decimal for charges (only payouts are whole units), so they are plain ×100.
 *
 * PayPal (https://developer.paypal.com/api/rest/reference/currency-codes/): HUF, JPY and TWD
 * "do not support decimals. If you pass a decimal amount, an error occurs."
 */
import { currencyInfo } from "./currencies";
import type { MoneyInput } from "./money";
import { formatMinor, moneyScale, parseMinor } from "./money";

export type GatewayUnit = {
  /** Digits after the decimal point in the integer the gateway takes (JPY 0, USD 2, KWD 3). */
  exponent: number;
  /** Decimals that can actually be charged (ISK/UGX 0 though written ×100; KWD 2 as the last digit is 0). */
  precision: number;
};

/** How Stripe writes amounts in a currency, from the currency table (src/shared/currencies.ts). */
export function stripeUnit(currency: string): GatewayUnit {
  return currencyInfo(currency)?.stripe ?? { exponent: 2, precision: 2 };
}

/**
 * An amount as Stripe's integer `amount`, computed exactly (no float multiplication), rounded half
 * away from zero to what the currency can be charged in.
 */
export function toStripeAmount(amount: MoneyInput, currency: string): number {
  const { exponent, precision } = stripeUnit(currency);
  return parseMinor(amount, precision) * 10 ** (exponent - precision);
}

/** Stripe's integer `amount` back as a decimal amount in the currency. */
export function fromStripeAmount(amount: number, currency: string): number {
  const { exponent } = stripeUnit(currency);
  return Number(formatMinor(amount, exponent));
}

/** Decimals PayPal accepts in an amount `value` for a currency. */
export function paypalDecimals(currency: string): number {
  return currencyInfo(currency)?.paypalDecimals ?? 2;
}

/**
 * An amount in Freshbos' minor units for the currency (moneyScale: cents, or thousandths for KWD) as
 * PayPal's `value` string: "12.50", or "1250" for JPY (rounded half away from zero to whole units).
 */
export function toPayPalValue(minor: number, currency: string): string {
  const decimals = paypalDecimals(currency);
  return formatMinor(parseMinor(formatMinor(minor, moneyScale(currency)), decimals), decimals);
}
