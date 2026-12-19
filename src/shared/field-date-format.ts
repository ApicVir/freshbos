/**
 * How a date field writes and reads dates (#544): in the business's number and date format
 * (Settings → Business → Number & Date Format, a locale), as digits: 06/30/2026 for en-US,
 * 30/06/2026 for en-GB, 30.06.2026 for de-DE, 2026-06-30 for en-CA. Dates are still stored as
 * YYYY-MM-DD, and a typed YYYY-MM-DD (or YYYY/M/D) date is always accepted too.
 */
import { isRealIsoDate } from "./iso-date";

type Part = "year" | "month" | "day";

export type FieldDateFormat = {
  locale: string;
  /** The order of the parts in this locale's numeric date. */
  order: [Part, Part, Part];
  /** A hint for the empty field, like "MM/DD/YYYY" or "DD.MM.YYYY". */
  pattern: string;
  format: (iso: string) => string;
};

// Direction marks some locales put around numbers.
const MARKS = /[‎‏؜]/g;

const cache = new Map<string, FieldDateFormat>();

/** The numeric date format of `locale` (falls back to en-US for an unknown locale). */
export function fieldDateFormat(locale: string): FieldDateFormat {
  const hit = cache.get(locale);
  if (hit) return hit;
  let dtf: Intl.DateTimeFormat;
  try {
    dtf = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      numberingSystem: "latn",
      calendar: "gregory",
      timeZone: "UTC",
    });
  } catch {
    return fieldDateFormat("en-US");
  }
  const parts = dtf.formatToParts(new Date(Date.UTC(2026, 10, 22)));
  const order = parts
    .filter((p) => p.type === "year" || p.type === "month" || p.type === "day")
    .map((p) => p.type as Part);
  if (order.length !== 3 || new Set(order).size !== 3) return fieldDateFormat("en-US");
  const pattern = parts
    .map((p) =>
      p.type === "year" ? "YYYY" : p.type === "month" ? "MM" : p.type === "day" ? "DD" : p.value,
    )
    .join("")
    .replaceAll(MARKS, "")
    .trim();
  const result: FieldDateFormat = {
    locale,
    order: order as [Part, Part, Part],
    pattern,
    format: (iso) => {
      if (!isRealIsoDate(iso)) return iso;
      const [y, m, d] = iso.split("-").map(Number);
      return dtf
        .format(new Date(Date.UTC(y, m - 1, d)))
        .replaceAll(MARKS, "")
        .trim();
    },
  };
  cache.set(locale, result);
  return result;
}

/** Digits split by separators (/ . - space, a trailing dot): the shape every numeric date has. */
const SHAPE = /^(\d{1,4})[\s./-]+(\d{1,2})[\s./-]+(\d{1,4})\.?$/;

/** The year, month and day a typed date names (not yet checked against the calendar), or null. */
function typedParts(text: string, fmt: FieldDateFormat): [string, string, string] | null {
  const m = SHAPE.exec(text.replaceAll(MARKS, "").trim());
  if (!m) return null;
  const groups = [m[1], m[2], m[3]];
  // Year first (YYYY-MM-DD, or this locale's own year-first order): year, month, day.
  if (groups[0].length === 4) return [groups[0], groups[1], groups[2]];
  if (fmt.order[0] === "year") return null;
  const at = (part: Part) => groups[fmt.order.indexOf(part)];
  const year = at("year");
  if (year.length !== 4 || at("month").length > 2 || at("day").length > 2) return null;
  return [year, at("month"), at("day")];
}

/**
 * A typed date as YYYY-MM-DD when it is a real calendar date, else null. Takes the business's
 * format (06/30/2026 in en-US, 30/06/2026 in en-GB, with or without leading zeros) and YYYY-MM-DD.
 */
export function parseFieldDate(text: string, fmt: FieldDateFormat): string | null {
  const parts = typedParts(text, fmt);
  if (!parts) return null;
  const iso = `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
  return isRealIsoDate(iso) ? iso : null;
}

/** Why typed text isn't a date the field can take, or null when it is one (or is empty). */
export function fieldDateProblem(text: string, fmt: FieldDateFormat): string | null {
  const t = text.trim();
  if (!t || parseFieldDate(t, fmt)) return null;
  if (typedParts(t, fmt)) return `${t} isn't a real date.`;
  const example = fmt.format("2026-03-31");
  return example === "2026-03-31"
    ? "Type the date as YYYY-MM-DD, like 2026-03-31."
    : `Type the date as ${fmt.pattern}, like ${example}, or as YYYY-MM-DD.`;
}
