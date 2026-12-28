// Amounts and dates in a file someone imports. What a person types is read by parseLocalizedAmount
// (money.ts) and parseFieldDate (field-date-format.ts).
import { CURRENCY_CODES, isKnownCurrency } from "./currencies";
import { DATE_FORMAT_CHOICES } from "./field-date-format";
import { isRealIsoDate } from "./iso-date";

/** The ways a file can write its amounts, each named by an example. */
export const AMOUNT_FORMATS = [
  "123,456.00",
  "123 456.00",
  "123.456,00",
  "123 456,00",
  "123'456.00",
] as const;
export type AmountFormat = (typeof AMOUNT_FORMATS)[number];

export const CHOOSE_FORMAT =
  "The amounts in this file can be read in more than one way. Choose how they are written (amountFormat).";

/** The minus, as banks also write it (U+2212, an en dash, a full-width hyphen), and what else can stand
 * around an amount. */
const MINUS = "-\u2212\u2013\uff0d";
const SIGNS = `${MINUS}+()`;
const NEGATIVE = new RegExp(`[${MINUS}]|\\([^()]*\\d[^()]*\\)`);

const SPACE = String.raw`[ \u00a0\u2009\u202f]`;
/** "$", "US$", "$US", "EUR", "kr", "Fr.", "S/" */
const MARK = String.raw`(?:\p{L}{0,3}\p{Sc}\p{L}{0,3}|\p{L}{2,3}\.?|\p{L}{1,2}/\.?)`;
/** One or two of them: "€ EUR", "$ US". */
const MARKS = `(${MARK}(?:${SPACE}+${MARK})?)?`;
const PATTERNS = Object.fromEntries(
  AMOUNT_FORMATS.map((format) => {
    const group = { " ": SPACE, "'": "['’]" }[format[3]] ?? `[${format[3]}]`;
    // 12,34,567.00, as in India.
    const lakhs = format[3] === "," ? String.raw`|[1-9]\d?(?:,\d{2})+,\d{3}` : "";
    return [
      format,
      new RegExp(
        `^${MARKS}${SPACE}*([1-9]\\d{0,2}(?:${group}\\d{3})+${lakhs}|\\d+)?(?:[${format[7]}](\\d+))?${SPACE}*${MARKS}$`,
        "u",
      ),
    ];
  }),
) as Record<AmountFormat, RegExp>;

/** How each currency is written beside an amount: "CA$" and "$", "R$", "£". */
let marks: Map<string, string[]> | undefined;
function marksOf(currency: string): string[] {
  marks ??= new Map(
    CURRENCY_CODES.map((code) => [
      code,
      (["symbol", "narrowSymbol"] as const).map((currencyDisplay) =>
        new Intl.NumberFormat("en", { style: "currency", currency: code, currencyDisplay })
          .format(0)
          .replaceAll(/[\d.,\s]/g, "")
          .toUpperCase(),
      ),
    ]),
  );
  return marks.get(currency) ?? [];
}

/** Whether what stands beside an amount is a currency, and not another one than `currency`. */
function marksCurrency(mark: string, currency?: string): boolean {
  const letters = mark.replaceAll(/[^\p{L}]/gu, "").toUpperCase();
  // Debit and credit notes. In "USD.50" the point can be the decimal one.
  if (/^(?:DR|DB|CR)$/.test(letters) || (mark.endsWith(".") && isKnownCurrency(letters)))
    return false;
  if (!currency) return true;
  const own = currency.toUpperCase();
  const sign = /\p{Sc}/u.exec(mark)?.[0];
  const ownMarks = marksOf(own);
  if (isKnownCurrency(letters))
    return letters === own && (!sign || ownMarks.some((m) => m.includes(sign)));
  if (!sign) return true;
  const written = letters + sign;
  if (ownMarks.includes(written)) return true;
  // £ isn't dollars, and neither are R$, MX$ or C$ US dollars.
  if (!ownMarks.some((m) => m.includes(sign))) return false;
  return (
    !letters ||
    own.startsWith(letters) ||
    !CURRENCY_CODES.some(
      (code) =>
        marksOf(code).includes(written) ||
        (code.startsWith(letters) && marksOf(code).some((m) => m.includes(sign))),
    )
  );
}

/**
 * An amount written in one format, as a plain decimal ("1250.50"), or null when it isn't one: in
 * "123.456,00", 1.250 is 1250 and 1250.50 is refused. It may have a sign, brackets for a negative,
 * and a currency; with `currency`, another currency's code or sign is refused.
 */
export function readCsvAmount(
  text: string,
  format: AmountFormat,
  currency?: string,
): string | null {
  // A sign or a bracket between digits is a date, a range or two numbers.
  if (!/\d/.test(text) || new RegExp(`\\d\\D*[${SIGNS}]\\D*\\d`).test(text)) return null;
  // "(125.00" was a negative amount, cut off.
  if (!/^[^()]*(?:\([^()]*\)[^()]*)*$/.test(text)) return null;
  // Right-to-left languages put direction marks around an amount.
  const plain = text
    .replaceAll(new RegExp(`[${SIGNS}\\u061c\\u200e\\u200f\\u2066-\\u2069]`, "g"), "")
    .trim();
  const match = PATTERNS[format].exec(plain);
  if (!match) return null;
  const [, before = "", whole = "0", decimals, after = ""] = match;
  // "$ CA" is one mark, "kr SEK" and "CA$ CAD" are two.
  const marks = [before, after]
    .flatMap((side) => {
      const parts = side.split(/\s+/);
      const rest = parts.filter((part) => !isKnownCurrency(part.toUpperCase()));
      return /\p{Sc}/u.test(side)
        ? [...parts.filter((part) => !rest.includes(part)), rest.join(" ")]
        : parts;
    })
    .filter(Boolean);
  if (!marks.every((mark) => marksCurrency(mark, currency))) return null;
  const amount = whole.replaceAll(/\D/g, "") + (decimals ? `.${decimals}` : "");
  // Brackets round a currency, "(USD) 45.00", take nothing off.
  return NEGATIVE.test(text) ? `-${amount}` : amount;
}

/** An amount can say which way it went: "45.00 DR", "CR 45.00". */
const DR_CR = /^(?:(DR|DB|CR)(?!\p{L})\.?\s*)?(.*?)(?:(?<!\p{L})(DR|DB|CR)\.?)?$/isu;
export function drCr(cell: string): { text: string; says: "in" | "out" | null } {
  const [, before, text, after] = DR_CR.exec(cell)!;
  const mark = (before ?? after)?.toUpperCase();
  return { text: text.trim(), says: mark ? (mark === "CR" ? "in" : "out") : null };
}

/** A percent, "7.5", "7,5" or "7.5%", as a plain decimal. It has no thousands, so no format to ask. */
export function readCsvPercent(text: string): string | null {
  const [, percent] = /^\+?(\d*[.,]?\d+)\s*%?$/.exec(text.trim()) ?? [];
  return percent?.replace(",", ".").replace(/^\./, "0.") ?? null;
}

/**
 * The format a file's amounts are written in, from all of them: "ask" when they would be other
 * amounts in another format (1.250 is 1,250 or 1.25), or when no one format reads them all.
 */
export function amountFormatOf(texts: Iterable<string>): AmountFormat | "ask" {
  const written = [...new Set(texts)];
  let fit: readonly AmountFormat[] = AMOUNT_FORMATS;
  for (const text of written) {
    const left = fit.filter((f) => readCsvAmount(text, f) !== null);
    if (left.length) fit = left;
    // Text that is no amount in any format says nothing about the others.
    else if (AMOUNT_FORMATS.some((f) => readCsvAmount(text, f) !== null)) return "ask";
  }
  return written.some((t) => new Set(fit.map((f) => readCsvAmount(t, f))).size > 1)
    ? "ask"
    : fit[0];
}

/** The ways a file can write a date as three numbers. */
export const CSV_DATE_FORMATS = DATE_FORMAT_CHOICES;
export type CsvDateFormat = (typeof CSV_DATE_FORMATS)[number];

export const CHOOSE_DATES =
  "The dates in this file could be day/month or month/day. Choose how they are written (dateFormat).";

const MONTHS =
  "january february march april may june july august september october november december".split(
    " ",
  );
/** 05/06/2026: which part is the day depends on who wrote it. */
const THREE_NUMBERS = /^(\d{1,4})\s*([./ -])\s*(\d{1,2})\s*\2\s*(\d{1,4})\.?$/;
/** Long enough for any date with its time, short enough that no pattern has much to try. */
const MAX_DATE_TEXT = 100;

/** The three numbers of a date that names neither its month nor a four-digit year first, or null. */
function threeNumbers(text: string): { sep: string; parts: [string, string, string] } | null {
  const m = THREE_NUMBERS.exec(withoutTime(text));
  return m && m[1].length < 3 ? { sep: m[2], parts: [m[1], m[3], m[4]] } : null;
}

/** Whether a date can be read in one format and not, or as another day, in the next. */
export const hasDateFormat = (text: string) => threeNumbers(text) !== null;

const withoutTime = (text: string) => {
  const plain = text.slice(0, MAX_DATE_TEXT).trim();
  const time = plain.search(/[T\s]\d{1,2}:\d{2}/i);
  return (time < 0 ? plain : plain.slice(0, time)).trim();
};

/**
 * A date as YYYY-MM-DD, or null when it isn't one in this format. The format is for three numbers:
 * 2026-01-31, 20260131 and 31 Jan 2026 read only one way, and are read in every format.
 */
export function readCsvDate(text: string, format: CsvDateFormat): string | null {
  const plain = withoutTime(text);
  const checked = (year: string, month: string | number, day: string) => {
    const full = year.length === 2 ? `${Number(year) < 50 ? 20 : 19}${year}` : year;
    const iso = `${full}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
    return isRealIsoDate(iso) ? iso : null;
  };
  const yearFirst =
    // OFX writes 20260415120000.000[-5:EST], and some banks copy that into a CSV.
    /^(\d{4})(\d{2})(\d{2})(?:\d{2}){0,3}(?:\.\d+)?(?:\[[^\]]+\])?$/.exec(plain) ??
    /^(\d{4})\s*[./ -]\s*(\d{1,2})\s*[./ -]\s*(\d{1,2})\.?$/.exec(plain);
  if (yearFirst) return checked(yearFirst[1], yearFirst[2], yearFirst[3]);
  const numbers = threeNumbers(plain);
  if (numbers) {
    const [a, b, c] = numbers.parts;
    if (format === "yyyy-mm-dd") return a.length === 2 && c.length < 3 ? checked(a, b, c) : null;
    if (c.length !== 2 && c.length !== 4) return null;
    return format === "dd/mm/yyyy" ? checked(c, b, a) : checked(c, a, b);
  }
  const named =
    /^(?:[a-z]+,?\s+)?(?:([a-z]{3,9})\.?[\s./-]*(\d{1,2})|(\d{1,2})[\s./-]*([a-z]{3,9})\.?),?[\s./-]*(\d{4}|\d{2})$/i.exec(
      plain,
    ) ?? /^(\d{4})[\s./-]+([a-z]{3,9})\.?[\s./-]+(\d{1,2})$/i.exec(plain);
  if (!named) return null;
  const [name, day, year] =
    named.length === 4
      ? [named[2], named[3], named[1]]
      : [named[1] ?? named[4], named[2] ?? named[3], named[5]];
  const month = MONTHS.findIndex((m) => m.startsWith(name.toLowerCase())) + 1;
  return month > 0 ? checked(year, month, day) : null;
}

/** The format that reads all of a file's dates, "ask" when they would be other days in another one. */
export function csvDateFormatOf(texts: Iterable<string>): CsvDateFormat | "ask" {
  const dates = [...new Set(texts)].flatMap((text) => {
    const numbers = threeNumbers(text);
    return numbers ? [{ text, ...numbers }] : [];
  });
  // 13.06.26 and 14.06.26 are two days of one year, not two years. With dashes, 24-01-31 and
  // 25-01-31 may well be two years.
  const different = (part: 0 | 2) => new Set(dates.map((d) => Number(d.parts[part]))).size;
  const daysFirst = different(0) > different(2);
  let fit: readonly CsvDateFormat[] = CSV_DATE_FORMATS;
  for (const { text, sep } of dates) {
    const reads = CSV_DATE_FORMATS.filter(
      (f) => readCsvDate(text, f) && (f !== "yyyy-mm-dd" || sep === "-" || !daysFirst),
    );
    // Dates with dots have the day first, unless one of the file's can't.
    const dotted = sep === "." && reads.includes("dd/mm/yyyy");
    if (reads.length > 0)
      fit = fit.filter((f) => (dotted ? f === "dd/mm/yyyy" : reads.includes(f)));
  }
  const either = dates.some((d) => new Set(fit.map((f) => readCsvDate(d.text, f))).size > 1);
  return fit.length === 0 || either ? "ask" : fit[0];
}
