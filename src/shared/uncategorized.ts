/**
 * One "Uncategorized Expenses" row in reports (#315). An expense can be uncategorized several ways:
 * no category, FreshBooks' imported "Uncategorized Expenses" category, the "Uncategorized" category
 * bank imports create, or a Reconcile "Expense refund" with no category. All of them are reported
 * together under this label, as FreshBooks does.
 */
export const UNCATEGORIZED_LABEL = "Uncategorized Expenses";

/** True for a category named Uncategorized, Uncategorised or Uncategorized Expense(s). */
export function isUncategorizedName(name: string | null | undefined): boolean {
  return /^uncategori[sz]ed(?: expenses?)?$/i.test((name ?? "").trim());
}
