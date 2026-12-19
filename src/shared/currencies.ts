/**
 * ISO 4217 currency codes and their minor units, shared by the API and the client. A static list,
 * so every runtime agrees (Intl.supportedValuesOf("currency") differs between engines and includes
 * long-withdrawn codes). Fund codes (BOV, CLF, USN, …) are left out: nobody is paid in them.
 *
 * Source: https://www.six-group.com/en/products-services/financial-information/data-standards.html
 * (ISO 4217 list one). A few recently withdrawn codes stay, so older books in them still validate.
 */

/** Currencies with no minor unit: amounts are whole units (ISO 4217 exponent 0). */
const ZERO_DECIMAL = [
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
];

/** Currencies with three decimals (ISO 4217 exponent 3). */
const THREE_DECIMAL = ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];

/** Every other current currency (exponent 2), plus recently withdrawn ones (BGN, HRK, SLL, VEF, ZWL). */
const TWO_DECIMAL =
  `AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP
  BYN BZD CAD CDF CHF CNY COP CRC CUC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP
  GMD GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD
  MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN
  QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY
  TTD TWD TZS UAH USD UYU UZS VED VEF VES WST XCD XCG YER ZAR ZMW ZWG ZWL`
    .split(/\s+/)
    .filter(Boolean);

const MINOR_UNITS = new Map<string, number>([
  ...ZERO_DECIMAL.map((c) => [c, 0] as const),
  ...TWO_DECIMAL.map((c) => [c, 2] as const),
  ...THREE_DECIMAL.map((c) => [c, 3] as const),
]);

/** Every currency code Freshbos accepts, sorted. */
export const CURRENCY_CODES: readonly string[] = [...MINOR_UNITS.keys()].sort();

/** True for a known ISO 4217 currency code (upper case, like "USD"). */
export function isKnownCurrency(code: unknown): code is string {
  return typeof code === "string" && MINOR_UNITS.has(code);
}

/** ISO 4217 minor units of a known currency (JPY 0, USD 2, KWD 3), or null for an unknown code. */
export function currencyMinorUnits(code: string): number | null {
  return MINOR_UNITS.get(code.toUpperCase()) ?? null;
}

/** The API's message for a currency code it doesn't know. */
export function unknownCurrencyMessage(code: string): string {
  return `${code} isn't a currency code Freshbos knows. Use an ISO 4217 code, such as USD or EUR.`;
}

/**
 * Why an amount can't be written in a currency, or null when it can. Freshbos keeps two decimals at
 * most, so only zero-decimal currencies are stricter: 1000.5 JPY doesn't exist.
 */
export function currencyDecimalsProblem(amount: string | number, code: string): string | null {
  if (currencyMinorUnits(code) !== 0) return null;
  const text = String(amount).trim();
  const fraction = /\.(\d*)$/.exec(text)?.[1] ?? "";
  if (/[1-9]/.test(fraction))
    return `${code.toUpperCase()} amounts are whole numbers, with no decimals`;
  return null;
}
