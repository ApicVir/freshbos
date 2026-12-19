/** Other income (Payments → Other Income): categories and taxes, shared by the list and the form. */

export const OTHER_INCOME_CATEGORIES = [
  "Advertising",
  "Affiliate Income",
  "Consulting / Workshop",
  "Sponsorship",
  "Interest Income",
  "Refund / Rebate",
  "Royalties",
  "General Income",
];

/** The category a new entry starts with. */
export const DEFAULT_OTHER_INCOME_CATEGORY = OTHER_INCOME_CATEGORIES[0];

/**
 * The categories the form offers. An entry's own category is always one of them (an import, the
 * API or a bank deposit can use another), so opening and saving an entry never changes it (#362).
 */
export function otherIncomeCategoryOptions(current: string | null | undefined): string[] {
  const value = (current ?? "").trim();
  return value && !OTHER_INCOME_CATEGORIES.includes(value)
    ? [value, ...OTHER_INCOME_CATEGORIES]
    : OTHER_INCOME_CATEGORIES;
}

export type OtherIncomeTax = { name: string; percent: string | null; amount: string };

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
    if (!Number.isFinite(amount) || amount === 0) return [];
    const percent = r.percent ?? r.rate ?? r.taxPercent;
    return [
      {
        name: String(r.name ?? r.taxName ?? "Tax").trim() || "Tax",
        percent:
          percent === null || percent === undefined || percent === "" ? null : String(percent),
        amount: amount.toFixed(2),
      },
    ];
  });
}
