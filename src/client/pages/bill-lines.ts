/**
 * The New / Edit Bill form's lines (pure, no React). A FreshBooks bill has lines, each with a
 * category, a description, a rate, a quantity (1 by default) and its taxes (support.freshbooks.com
 * "How do bills work?"). The server (POST/PUT /api/resources/bills with `lines`) works the totals
 * out the same way: a line's amount is rate × qty, and its tax is the amount typed in, else the
 * chosen tax's rate of the line's amount.
 */
import { lineAmountMinor, parseMinor, percentOfMinor } from "../../shared/money";

export type BillLineDraft = {
  key: string;
  category: string;
  description: string;
  /** Unit cost (FreshBooks' Rate). */
  rate: string;
  /** Qty; blank means 1. */
  quantity: string;
  /** A tax from Settings → Taxes, or "" for none (a typed tax amount is then matched by its rate). */
  taxName: string;
  /** Typed tax amount; blank means "the tax's rate of the amount". */
  taxAmount: string;
};

export type BillTaxOption = { name: string; percent: string | null };

let seq = 0;
export function blankBillLine(category = ""): BillLineDraft {
  seq += 1;
  return {
    key: `line-${seq}`,
    category,
    description: "",
    rate: "",
    quantity: "1",
    taxName: "",
    taxAmount: "",
  };
}

const minor = (v: string): number => {
  const n = parseMinor(v.trim());
  return Number.isFinite(n) ? n : 0;
};

const qtyOf = (line: BillLineDraft) => line.quantity.trim() || "1";

/** A line's amount in minor units: rate × qty, rounded to the cent once. */
export function billLineAmountMinor(line: BillLineDraft): number {
  const rate = line.rate.trim();
  if (!rate || !Number.isFinite(Number(rate)) || !Number.isFinite(Number(qtyOf(line)))) return 0;
  return lineAmountMinor(qtyOf(line), rate);
}

function taxRate(line: BillLineDraft, taxes: BillTaxOption[]): string | null {
  if (!line.taxName) return null;
  return taxes.find((t) => t.name.toLowerCase() === line.taxName.toLowerCase())?.percent ?? null;
}

/** A line's tax in minor units: the typed amount, else the tax's rate of the line's amount. */
export function billLineTaxMinor(line: BillLineDraft, taxes: BillTaxOption[]): number {
  if (line.taxAmount.trim()) return minor(line.taxAmount);
  const rate = taxRate(line, taxes);
  return rate ? percentOfMinor(billLineAmountMinor(line), rate) : 0;
}

export function billTotalsMinor(lines: BillLineDraft[], taxes: BillTaxOption[]) {
  const subtotal = lines.reduce((s, l) => s + billLineAmountMinor(l), 0);
  const tax = lines.reduce((s, l) => s + billLineTaxMinor(l, taxes), 0);
  return { subtotal, tax, total: subtotal + tax };
}

/** The lines as the API takes them. Blank rows are left out. */
export function billLinesBody(lines: BillLineDraft[]) {
  return lines
    .filter((l) => l.rate.trim() || l.taxAmount.trim() || l.category.trim() || l.description.trim())
    .map((l) => ({
      category: l.category.trim() || null,
      description: l.description.trim() || null,
      quantity: qtyOf(l),
      unitCost: l.rate.trim() || "0",
      ...(l.taxName ? { taxName: l.taxName } : {}),
      ...(l.taxAmount.trim() ? { taxAmount: l.taxAmount.trim() } : {}),
    }));
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const moneyText = (v: unknown): string => {
  const a = isRecord(v) ? v.amount : v;
  return a === undefined || a === null ? "" : String(a);
};
const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/**
 * A saved bill's lines for the edit form, with each line's quantity and rate (bills imported from
 * FreshBooks keep theirs). A line with no rate, or whose rate × qty isn't its amount, is shown as
 * 1 × its amount. A tax that is exactly its rate of the amount is left blank, so changing the
 * amount changes the tax too; any other tax amount is kept as typed.
 */
export function billLinesFromRaw(
  raw: Json,
  billAmount: string | number | null | undefined,
  taxes: BillTaxOption[],
): BillLineDraft[] {
  const stored = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  if (stored.length === 0) {
    // A bill with no lines (an old import): one line for its total.
    const line = blankBillLine(text(raw.category));
    line.rate = billAmount === undefined || billAmount === null ? "" : String(billAmount);
    return [line];
  }
  return stored.map((l) => {
    const line = blankBillLine(text(l.category));
    line.description = text(l.description);
    const amount = moneyText(l.amount);
    const qty = text(l.quantity ?? l.qty);
    const rate = moneyText(l.unit_cost);
    line.quantity = qty || "1";
    line.rate = rate;
    if (!rate || billLineAmountMinor(line) !== minor(amount)) {
      line.quantity = "1";
      line.rate = amount;
    }
    line.taxName = text(l.tax_name1);
    const tax = moneyText(l.tax_amount1);
    if (tax && minor(tax) !== 0) {
      // Typed amount unless it's just the named tax's rate of the amount. A tax that isn't in
      // Settings → Taxes (an import) keeps its name and amount.
      if (billLineTaxMinor(line, taxes) !== minor(tax)) line.taxAmount = tax;
    } else {
      line.taxName = "";
    }
    return line;
  });
}
