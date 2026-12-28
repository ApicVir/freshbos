/** Import Expenses (Expenses → More Actions): which columns a file has, and the expense each row is. */
import type { CsvField, CsvRow } from "../../shared/csv-import";
import { moneyAmountProblem } from "../../shared/money";
import { isUncategorizedName } from "../../shared/uncategorized";

type ExpenseCsvField = "date" | "vendor" | "category" | "amount" | "currency" | "notes";

export const EXPENSE_CSV_FIELDS: Array<CsvField<ExpenseCsvField>> = [
  {
    key: "date",
    label: "Date",
    aliases: ["date", "expense date", "transaction date"],
    type: "date",
    required: true,
  },
  { key: "vendor", label: "Vendor", aliases: ["vendor", "merchant", "payee"], required: true },
  {
    key: "amount",
    label: "Amount",
    aliases: ["amount", "total"],
    type: "amount",
    required: true,
  },
  { key: "category", label: "Category", aliases: ["category", "expense category"] },
  { key: "notes", label: "Notes", aliases: ["notes", "description", "note", "memo"] },
  {
    key: "currency",
    label: "Currency",
    aliases: ["currency", "currency code"],
    type: "currency",
    required: true,
  },
];

export type PlannedExpense = {
  line: number;
  date: string;
  vendor: string;
  amount: string;
  currency: string;
  notes: string;
  category: { sourceId: string; name: string } | null;
  problem?: string;
};

export function planExpenseImport(
  rows: Array<CsvRow<ExpenseCsvField>>,
  categories: Array<{ sourceId: string; name: string }>,
  /** The one Uncategorized Expenses category, which every spelling of it means (#687). */
  uncategorizedId: string | null,
): PlannedExpense[] {
  const byName = new Map(categories.map((c) => [c.name.trim().toLowerCase(), c]));
  return rows.map(({ line, values, problems }) => {
    const { date, vendor, amount, currency, notes } = values;
    const why = [...problems];
    if (amount && Number(amount) <= 0) why.push("The amount must be more than zero");
    const amountProblem = amount && currency ? moneyAmountProblem(Number(amount), currency) : null;
    if (amountProblem) why.push(amountProblem);
    const uncategorized = isUncategorizedName(values.category);
    const category =
      (uncategorized
        ? categories.find((c) => c.sourceId === uncategorizedId)
        : byName.get(values.category.toLowerCase())) ?? null;
    if (values.category && !uncategorized && !category)
      why.push(`No category named "${values.category}"`);
    return {
      line,
      date,
      vendor,
      amount,
      currency,
      notes,
      category,
      problem: why.join("; ") || undefined,
    };
  });
}

/** For POST /api/resources/expenses. */
export function importedExpenseBody(e: PlannedExpense): Record<string, unknown> {
  return {
    date: e.date,
    vendor: e.vendor,
    title: e.vendor,
    ...(e.category
      ? {
          categorySourceId: e.category.sourceId,
          category_source_id: e.category.sourceId,
          category_name: e.category.name,
        }
      : {}),
    amount: Number(e.amount),
    currency_code: e.currency,
    currencyCode: e.currency,
    notes: e.notes,
    from_bulk_import: 1,
  };
}
