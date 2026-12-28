/**
 * Import Items (Items and Services → More Actions → Import Items) reads a CSV by its header names
 * (#685): the ones Export Items writes, and what other apps call them.
 */
import type { CsvField, CsvRow } from "../../shared/csv-import";
import { itemRateProblem, storedItemRate } from "../../shared/money";

type ItemField = "name" | "description" | "sku" | "stock" | "rate" | "currency";

export const ITEM_CSV_FIELDS: Array<CsvField<ItemField>> = [
  { key: "name", label: "Name", aliases: ["name", "item name", "item", "title"], required: true },
  {
    key: "description",
    label: "Description",
    aliases: ["description", "item description", "notes"],
  },
  { key: "sku", label: "SKU", aliases: ["sku", "item sku", "code"] },
  {
    key: "stock",
    label: "Stock",
    aliases: ["stock", "current stock", "inventory", "quantity", "qty"],
    type: "quantity",
  },
  {
    key: "rate",
    label: "Rate",
    aliases: ["rate", "unit cost", "price", "unit price", "amount"],
    type: "amount",
    required: true,
  },
  {
    key: "currency",
    label: "Currency",
    aliases: ["currency", "currency code"],
    type: "currency",
    required: true,
  },
];

export type PlannedItem = {
  line: number;
  name: string;
  description: string;
  sku: string;
  /** Tracked stock, or null when the row leaves Stock blank (inventory not tracked). */
  stock: string | null;
  /**
   * Unit cost as an item stores it (storedItemRate): up to 4 decimals, at least the currency's
   * stored scale ("1234.50", "0.0055", "1500.00" for JPY, which every amount stores in cents).
   */
  rate: string;
  currency: string;
  problem?: string;
  /** An item with its name is there already, or stands above it in the file. */
  exists: boolean;
};

const norm = (name: string) => name.trim().toLowerCase().replaceAll(/\s+/g, " ");

export function planItemImport(
  rows: Array<CsvRow<ItemField>>,
  existingNames: Iterable<string>,
): PlannedItem[] {
  const known = new Set(Array.from(existingNames, norm));
  return rows.map(({ line, values, problems }) => {
    const { name, description, sku, stock, rate, currency } = values;
    const why = [...problems];
    if (rate.startsWith("-")) why.push(`The rate ${rate} can't be negative`);
    else if (rate && currency) {
      // Up to 4 decimals, as an item saved from an invoice line keeps (#688, #763).
      const problem = itemRateProblem(rate, currency);
      if (problem) why.push(problem);
    }
    if (stock && !/^\d+$/.test(stock)) why.push(`The stock ${stock} must be a whole number`);
    const exists = known.has(norm(name));
    if (name && !why.length) known.add(norm(name));
    return {
      line,
      name,
      description,
      sku,
      stock: stock ? String(Number(stock)) : null,
      rate: why.length ? rate : storedItemRate(rate, currency),
      currency,
      problem: why.join("; ") || undefined,
      exists,
    };
  });
}
