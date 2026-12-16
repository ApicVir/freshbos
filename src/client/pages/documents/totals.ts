// Document totals (invoices, estimates, proposals, credit notes) computed in integer minor units.
// Discounts are applied before tax, each line is rounded to the cent, and each tax is rounded per line.
import { fromMinor, toMinor } from "../../../shared/business";

export type TotalsLine = {
  rate: number | string;
  qty: number | string;
  taxName1?: string | null;
  taxPercent1?: number | null;
  taxName2?: string | null;
  taxPercent2?: number | null;
};

export type TaxTotal = {
  name: string;
  percent: number;
  /** Registration number from the configured tax record, when known. */
  registrationNumber?: string;
  amount: number;
};

export type DocumentTotals = {
  lineTotals: number[];
  subtotal: number;
  discountAmount: number;
  taxes: TaxTotal[];
  taxTotal: number;
  total: number;
};

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(x) ? x : 0;
}

/** Line total in minor units: unit price in cents times quantity, rounded once. */
export function lineTotalMinor(line: Pick<TotalsLine, "rate" | "qty">): number {
  return Math.round(toMinor(n(line.rate)) * n(line.qty));
}

export function computeDocumentTotals(
  lines: TotalsLine[],
  opts: {
    discountPercent?: number | null;
    /** Absolute discount; wins over discountPercent when given. */
    discountAmount?: number | null;
    /** Registration numbers by tax name, from the user's tax records. */
    taxNumbers?: Record<string, string | undefined>;
  } = {},
): DocumentTotals {
  const lineMinor = lines.map(lineTotalMinor);
  const subtotalMinor = lineMinor.reduce((a, b) => a + b, 0);

  let discountMinor =
    opts.discountAmount != null && n(opts.discountAmount) > 0
      ? toMinor(n(opts.discountAmount))
      : Math.round((subtotalMinor * n(opts.discountPercent)) / 100);
  discountMinor = Math.max(0, Math.min(discountMinor, Math.max(0, subtotalMinor)));

  // Spread the discount over lines in proportion to their totals, so tax is charged on discounted amounts.
  const factor = subtotalMinor > 0 ? (subtotalMinor - discountMinor) / subtotalMinor : 1;

  const taxMap = new Map<string, { name: string; percent: number; minor: number }>();
  const addTax = (name: string | null | undefined, percent: number | null | undefined, baseMinor: number) => {
    const pct = n(percent);
    if (!name || !pct) return;
    const key = `${name}:${pct}`;
    const cur = taxMap.get(key) ?? { name, percent: pct, minor: 0 };
    cur.minor += Math.round((baseMinor * pct) / 100);
    taxMap.set(key, cur);
  };
  lines.forEach((line, i) => {
    const base = Math.round(lineMinor[i] * factor);
    addTax(line.taxName1, line.taxPercent1, base);
    addTax(line.taxName2, line.taxPercent2, base);
  });

  const taxes: TaxTotal[] = Array.from(taxMap.values()).map((t) => ({
    name: t.name,
    percent: t.percent,
    registrationNumber: opts.taxNumbers?.[t.name] || undefined,
    amount: fromMinor(t.minor),
  }));
  const taxMinor = Array.from(taxMap.values()).reduce((a, t) => a + t.minor, 0);

  return {
    lineTotals: lineMinor.map((m) => fromMinor(m)),
    subtotal: fromMinor(subtotalMinor),
    discountAmount: fromMinor(discountMinor),
    taxes,
    taxTotal: fromMinor(taxMinor),
    total: fromMinor(subtotalMinor - discountMinor + taxMinor),
  };
}
