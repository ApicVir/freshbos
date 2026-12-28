/** Other income (Payments → Other Income): categories and taxes, shared by the list and the form. */
import { splitExpenseTotal } from "../../shared/expense-tax";
import {
  fromThousandths,
  moneyAmountProblem,
  storedMoney,
  toThousandths,
} from "../../shared/money";
import type { CsvField, CsvRow } from "../../shared/csv-import";

/**
 * FreshBooks' income types: "choose from these income types: Advertising & Affiliate Income,
 * In-Person Sales, Online Sales, Rental Income, or Other" (#362).
 */
export const OTHER_INCOME_CATEGORIES = [
  "Advertising & Affiliate Income",
  "In-Person Sales",
  "Online Sales",
  "Rental Income",
  "Other",
];

/** The category a new entry starts with. */
export const DEFAULT_OTHER_INCOME_CATEGORY = "Other";

/**
 * The categories the form offers: FreshBooks' types, then every other category already in use
 * (older entries, imports, Stripe and PayPal's "Tips"). An entry's own category is always one of
 * them, so opening and saving an entry never changes it (#362).
 */
export function otherIncomeCategoryOptions(
  current: string | null | undefined,
  inUse: Array<string | null | undefined> = [],
): string[] {
  const out = [...OTHER_INCOME_CATEGORIES];
  for (const c of [current, ...inUse]) {
    const value = (c ?? "").trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

type PastEntry = {
  sourceName?: string | null;
  title?: string | null;
  categoryName?: string | null;
  date?: string | null;
  issueDate?: string | null;
};

/**
 * Sources used before, most recent first, each with the category it was last recorded under:
 * FreshBooks offers "a pre-existing list of sources you've used before", and "the category will
 * automatically fill in based on how you categorized it previously" (#362).
 */
export function pastOtherIncomeSources(
  rows: PastEntry[],
): Array<{ source: string; category: string | null }> {
  const sorted = [...rows].sort((a, b) =>
    String(b.date ?? b.issueDate ?? "").localeCompare(String(a.date ?? a.issueDate ?? "")),
  );
  const seen = new Map<string, { source: string; category: string | null }>();
  for (const r of sorted) {
    const source = String(r.sourceName ?? r.title ?? "").trim();
    if (!source || seen.has(source.toLowerCase())) continue;
    seen.set(source.toLowerCase(), { source, category: r.categoryName?.trim() || null });
  }
  return [...seen.values()];
}

/** The category a source was last recorded under, or null for a new source. */
export function categoryForSource(
  sources: Array<{ source: string; category: string | null }>,
  source: string,
): string | null {
  const key = source.trim().toLowerCase();
  return sources.find((s) => s.source.toLowerCase() === key)?.category ?? null;
}

export type OtherIncomeTax = { name: string; percent: string | null; amount: string };

/** A 0% tax, not one without a rate. It is kept with no amount: the Sales Tax Summary counts it. */
export function isZeroRate(percent: unknown): boolean {
  return percent != null && String(percent).trim() !== "" && Number(percent) === 0;
}

/** The taxes stored on an entry (`taxesJson`, or FreshBooks' `taxes`), as the form edits them. */
export function otherIncomeTaxesOf(value: unknown): OtherIncomeTax[] {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((t) => {
    if (!t || typeof t !== "object") return [];
    const r = t as Record<string, unknown>;
    const rawAmount = r.amount ?? r.taxAmount;
    const amount = Number(
      rawAmount && typeof rawAmount === "object"
        ? (rawAmount as { amount?: unknown }).amount
        : rawAmount,
    );
    const percent = r.percent ?? r.rate ?? r.taxPercent;
    if (!Number.isFinite(amount) || (amount === 0 && !isZeroRate(percent))) return [];
    return [
      {
        name: String(r.name ?? r.taxName ?? "Tax").trim() || "Tax",
        percent:
          percent === null || percent === undefined || percent === "" ? null : String(percent),
        // As stored, to the fils for KWD (#460): "0.50", "0.505".
        amount: fromThousandths(toThousandths(amount)),
      },
    ];
  });
}

/**
 * The tax each of an entry's (up to two) taxes gives on its amount, which includes them: the
 * taxes are taken out of it as an expense's are (taxesInsideTotalMinor), so a 114.45
 * entry at 5% GST plus 9% compound QST gives 5.00 and 9.45. A tax typed by hand, or without a rate,
 * comes out of the amount first. Null for a slot with no rate.
 */
export function otherIncomeSuggestedTaxes(
  amount: number | null,
  slots: ReadonlyArray<{ name: string; percent: string | null; amount?: string }>,
  isCompound: (taxName: string) => boolean,
  currency?: string | null,
): Array<string | null> {
  if (amount === null || amount <= 0) return slots.map(() => null);
  const used = slots.filter((s) => s.name);
  const hasRate = (s: (typeof slots)[number]) => Number(s.percent) > 0;
  /** What a slot's rate gives; `typed` keeps the amounts in the other slots as they are. */
  const given = (own: (typeof slots)[number], typed: boolean) =>
    // In the currency's decimals: 3 for KWD and the other three-decimal currencies (#481).
    splitExpenseTotal(
      amount,
      used.map((s) =>
        s !== own && s.amount?.trim() && (typed || !hasRate(s))
          ? { name: s.name, percent: null, amount: s.amount }
          : { name: s.name, percent: s.percent, amount: 0 },
      ),
      isCompound,
      currency,
    ).taxes[used.indexOf(own)].amount;
  return slots.map((s) => {
    if (s.name && isZeroRate(s.percent)) return storedMoney(0, currency);
    if (!s.name || !hasRate(s)) return null;
    // Two saved taxes that both follow their rates are worked out together, so each still matches.
    const together = given(s, false);
    return s.amount?.trim() && Number(s.amount) === Number(together) ? together : given(s, true);
  });
}

/**
 * The tax slots when the entry's amount changes. A tax that is what its rate gives on the old amount
 * is emptied, so it follows the new one (an empty slot saves the suggested tax). One typed as
 * something else is kept.
 */
export function taxSlotsForNewAmount<S extends { amount: string; manual?: boolean }>(
  slots: readonly S[],
  /** otherIncomeSuggestedTaxes for the old amount. */
  suggested: ReadonlyArray<string | null>,
): S[] {
  return slots.map((s, i) => {
    if (!s.amount.trim() || s.manual || suggested[i] == null) return s;
    // Classify a saved tax once. A later keystroke can happen to match a manual amount.
    return Number(s.amount) === Number(suggested[i])
      ? { ...s, amount: "" }
      : { ...s, manual: true };
  });
}

export type TaxSlot = { name: string; percent: string | null; amount: string; manual?: boolean };

export function editIncomeTax(
  slots: TaxSlot[],
  suggested: ReadonlyArray<string | null>,
  index: number,
  patch: Partial<TaxSlot>,
) {
  // Identify the automatic tax before the edit changes what its rate would give.
  const next = taxSlotsForNewAmount(slots, suggested);
  next[index] = { ...slots[index], ...patch };
  return next;
}

/** The columns Payments → Other Income exports, and the import reads back (with a few aliases). */
export const OTHER_INCOME_CSV_COLUMNS = [
  "date",
  "source",
  "category",
  "client",
  "method",
  "notes",
  "amount",
  "taxName",
  "taxPercent",
  "taxAmount",
  "currency",
] as const;

type OtherIncomeCsvField = (typeof OTHER_INCOME_CSV_COLUMNS)[number];

export const OTHER_INCOME_CSV_FIELDS: Array<CsvField<OtherIncomeCsvField>> = [
  { key: "date", label: "Date", aliases: ["date", "date received"], type: "date", required: true },
  {
    key: "source",
    label: "Source",
    aliases: ["source", "source name", "income source"],
    required: true,
  },
  { key: "amount", label: "Amount", aliases: ["amount", "total"], type: "amount", required: true },
  { key: "category", label: "Category", aliases: ["category", "income type"] },
  { key: "client", label: "Client", aliases: ["client", "client name"] },
  { key: "method", label: "Method", aliases: ["method", "payment method", "payment type"] },
  { key: "notes", label: "Notes", aliases: ["notes", "note", "description"] },
  // Two taxes stand in one cell: "Tax A; Tax B", "5; 10" and "5.00; 10.00".
  { key: "taxName", label: "Tax name", aliases: ["tax name"] },
  {
    key: "taxPercent",
    label: "Tax percent",
    aliases: ["tax percent", "tax rate"],
    type: "percent",
    list: true,
  },
  {
    key: "taxAmount",
    label: "Tax amount",
    aliases: ["tax amount", "tax"],
    type: "amount",
    list: true,
  },
  {
    key: "currency",
    label: "Currency",
    aliases: ["currency", "currency code"],
    type: "currency",
    required: true,
  },
];

export type PlannedOtherIncome = {
  line: number;
  problem?: string;
  /** For POST /api/resources/otherIncomes. */
  body: {
    sourceName: string;
    categoryName: string;
    clientSourceId: string | null;
    paymentType: string;
    date: string;
    amount: string;
    currencyCode: string;
    taxes: OtherIncomeTax[];
    note: string;
  };
};

/**
 * Other income from a file (FreshBooks points to CSV import for bulk entries): an amount above zero,
 * a known client when one is named, and an amount for every tax, together no larger than the entry's.
 */
export function planOtherIncomeImport(
  rows: Array<CsvRow<OtherIncomeCsvField>>,
  clients: Array<{ sourceId: string; name: string }>,
): PlannedOtherIncome[] {
  const clientsNamed = (name: string) =>
    clients.filter((c) => c.name.trim().toLowerCase() === name.toLowerCase());
  const list = (text: string) => (text ? text.split(";").map((part) => part.trim()) : []);
  return rows.map(({ line, values: v, problems }) => {
    const why = [...problems];
    const { currency } = v;
    const amount = Number(v.amount);
    if (v.amount && amount <= 0) why.push("The amount must be more than zero");
    const amountProblem = v.amount && currency ? moneyAmountProblem(amount, currency) : null;
    if (amountProblem) why.push(amountProblem);
    const named = v.client ? clientsNamed(v.client) : [];
    const clientSourceId = named[0]?.sourceId ?? null;
    if (v.client && !clientSourceId) why.push(`No client named "${v.client}"`);
    if (named.length > 1)
      why.push(
        `More than one client is named "${v.client}": in BosBooks, give each its own name, then import again`,
      );

    const [names, percents, amounts] = [v.taxName, v.taxPercent, v.taxAmount].map(list);
    const taxes: OtherIncomeTax[] = [];
    // A list with a part that can't be read is said already, and leaves that part empty.
    if (!problems.length) {
      if (
        Math.max(names.length, percents.length) > amounts.length ||
        (amounts.length > 1 && amounts.includes(""))
      )
        why.push("Give an amount for each tax, like 5.00; 10.00");
      amounts.forEach((text, i) => {
        const tax = Number(text);
        const percent = percents[i] || null;
        const taxProblem = moneyAmountProblem(tax, currency);
        if (taxProblem) why.push(`Tax: ${taxProblem}`);
        if (tax < 0) why.push("A tax can't be less than zero");
        if (tax > 0 || (names[i] && isZeroRate(percent)))
          taxes.push({ name: names[i] || "Tax", percent, amount: storedMoney(tax, currency) });
      });
      const total = amounts.reduce((sum, text) => sum + toThousandths(Number(text)), 0);
      if (total > toThousandths(amount))
        why.push("The tax can't be more than the amount, which includes it");
    }
    return {
      line,
      problem: why.join("; ") || undefined,
      body: {
        sourceName: v.source,
        categoryName: v.category || DEFAULT_OTHER_INCOME_CATEGORY,
        clientSourceId,
        paymentType: v.method || "Bank Transfer",
        date: v.date,
        amount: v.amount && currency ? storedMoney(amount, currency) : "",
        currencyCode: currency,
        taxes,
        note: v.notes,
      },
    };
  });
}
