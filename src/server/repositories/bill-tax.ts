/**
 * Tax on vendor bills (#160). A bill keeps its subtotal and tax separately, the way FreshBooks
 * does: each line has up to two taxes (`tax_name1`, `tax_percent1`, `tax_amount1`, ...) and the
 * bill has `tax_amount` and `total_amount`. Bills entered in Freshbos store the same shape in
 * their raw JSON, so bills imported from FreshBooks and bills made here are read the same way.
 *
 * The bill posts like a paid expense: the cost to the expense account, the recoverable tax to
 * Sales Taxes, and the total to Accounts Payable. Which taxes are recoverable, and the tax lines
 * the ledger and the Sales Tax Summary share, come from src/server/repositories/tax-lines.ts.
 */
import type { DatabaseClient } from "../../db/client";
import { billPayments, bills } from "../../db/schema";
import { parseMinor, percentOfMinor } from "../../shared/money";
import type { TaxRules } from "./account-mapping";
import { allocateCash } from "./cash-allocation";
import type { CashDocument, CashEntry, CashStep } from "./cash-allocation";

export type BillTax = { name: string; percent: string | null; amountMinor: number };

type JsonRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is JsonRecord =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A FreshBooks money value (`{ amount, code }`), a decimal string or a number, in minor units. */
function moneyMinor(value: unknown): number {
  const v = isRecord(value) ? value.amount : value;
  if (v === undefined || v === null || v === "") return 0;
  const minor = parseMinor(typeof v === "number" ? String(v) : (v as string));
  return Number.isFinite(minor) ? minor : 0;
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function asRecord(raw: unknown): JsonRecord {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * The taxes on a bill, by tax name, from its lines (FreshBooks' shape). A bill with a tax total
 * but no named line taxes keeps that total as one unnamed "Tax".
 */
export function billTaxes(rawJson: unknown): BillTax[] {
  const raw = asRecord(rawJson);
  const byName = new Map<string, BillTax>();
  const add = (name: unknown, percent: unknown, amount: unknown) => {
    const minor = moneyMinor(amount);
    if (minor === 0) return;
    const key = text(name) ?? "Tax";
    const prev = byName.get(key);
    if (prev) prev.amountMinor += minor;
    else byName.set(key, { name: key, percent: text(percent), amountMinor: minor });
  };
  const lines = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  for (const l of lines) {
    for (const i of [1, 2]) {
      add(
        l[`tax_name${i}`] ?? l[`taxName${i}`],
        l[`tax_percent${i}`] ?? l[`taxPercent${i}`],
        l[`tax_amount${i}`] ?? l[`taxAmount${i}`],
      );
    }
  }
  if (byName.size === 0) add(null, null, raw.tax_amount ?? raw.taxAmount);
  return [...byName.values()];
}

/** The category a bill line names: FreshBooks' `categoryid` and/or `category` (a name or an object). */
export type BillLineCategory = { sourceId: string | null; name: string | null };

export type BillCostLine = {
  category: BillLineCategory;
  description: string | null;
  /** The line's share of the bill's cost (its amount plus the tax that isn't recoverable). */
  costMinor: number;
};

function billLineCategory(l: JsonRecord): BillLineCategory {
  const cat = l.category;
  const obj = isRecord(cat) ? cat : {};
  return {
    sourceId: text(l.categoryid ?? l.category_id ?? l.categorySourceId ?? obj.categoryid ?? obj.id),
    name: isRecord(cat) ? text(obj.category ?? obj.name) : text(cat),
  };
}

/**
 * A bill's cost split over its lines (#204): each line's amount plus its taxes that aren't
 * recoverable, so each line can post to its own expense category, the way FreshBooks posts a bill.
 * The lines always add up to `costMinor` (the bill's total less its recoverable tax): any cent
 * the lines don't explain (a bill stored without lines, or rounding) goes to the last line.
 */
export function billCostLines(
  rawJson: unknown,
  costMinor: number,
  recoverable: (taxName: string) => boolean,
): BillCostLine[] {
  const raw = asRecord(rawJson);
  const lines = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  const out: BillCostLine[] = lines.map((l) => {
    let minor = moneyMinor(l.amount ?? l.subtotal);
    for (const i of [1, 2]) {
      const tax = moneyMinor(l[`tax_amount${i}`] ?? l[`taxAmount${i}`]);
      if (tax !== 0 && !recoverable(text(l[`tax_name${i}`] ?? l[`taxName${i}`]) ?? "Tax"))
        minor += tax;
    }
    return { category: billLineCategory(l), description: text(l.description), costMinor: minor };
  });
  if (out.length === 0)
    out.push({
      category: billLineCategory(raw),
      description: text(raw.notes),
      costMinor: 0,
    });
  const explained = out.reduce((s, l) => s + l.costMinor, 0);
  out[out.length - 1].costMinor += costMinor - explained;
  return out;
}

/** The bill's total tax, in minor units. */
export function billTaxMinor(rawJson: unknown): number {
  return billTaxes(rawJson).reduce((s, t) => s + t.amountMinor, 0);
}

export type ConfiguredTax = { name: string | null; amount: string | null };

/**
 * Which tax a new bill's tax amount is (#160). The tax named in the request wins (its rate comes
 * from Settings → Taxes when not sent). Without a name, the configured tax whose rate on the
 * subtotal gives exactly this amount is used, or the only tax there is. With no taxes set up the
 * amount is kept as an unnamed "Tax". Otherwise the request must say which tax: `choices` lists them.
 */
export function pickBillTax(
  configured: ConfiguredTax[],
  subtotalMinor: number,
  taxMinor: number,
  requested: { name: string | null; percent: string | null },
): { name: string; percent: string | null } | { choices: string[] } {
  const named = configured.filter((t): t is { name: string; amount: string | null } =>
    Boolean(t.name?.trim()),
  );
  if (requested.name) {
    const def = named.find((t) => t.name.trim().toLowerCase() === requested.name!.toLowerCase());
    return {
      name: def?.name.trim() ?? requested.name,
      percent: requested.percent ?? def?.amount ?? null,
    };
  }
  if (named.length === 0) return { name: "Tax", percent: requested.percent };
  const matches = named.filter((t) => percentOfMinor(subtotalMinor, t.amount) === taxMinor);
  const pick = matches.length === 1 ? matches[0] : named.length === 1 ? named[0] : undefined;
  if (pick) return { name: pick.name.trim(), percent: requested.percent ?? pick.amount };
  return { choices: (matches.length > 1 ? matches : named).map((t) => t.name.trim()) };
}

type BillRow = typeof bills.$inferSelect;
type BillPaymentRow = typeof billPayments.$inferSelect;

/** A bill that is in the books: not deleted, not a draft, with an issue date (as the ledger posts it). */
export function isPostedBill(
  b: Pick<BillRow, "visibilityState" | "issueDate" | "status">,
): boolean {
  return (
    b.visibilityState !== 1 && Boolean(b.issueDate) && (b.status ?? "").toLowerCase() !== "draft"
  );
}

const sameCurrency = (a: string | null | undefined, b: string | null | undefined, base: string) =>
  (a || base).toUpperCase() === (b || base).toUpperCase();

/**
 * Whether a payment can settle its bill (#233): the bill is in the books and the payment is in the
 * bill's currency. New payments are checked when they are recorded; this keeps payments stored
 * before that (or imported) from settling a deleted bill, or a bill in another currency.
 */
export function paymentSettlesBill(
  p: Pick<BillPaymentRow, "currencyCode">,
  b: Pick<BillRow, "visibilityState" | "issueDate" | "status" | "currencyCode">,
  baseCurrency: string,
): boolean {
  return isPostedBill(b) && sameCurrency(p.currencyCode, b.currencyCode, baseCurrency);
}

/**
 * Cash-basis allocation of bill payments (#160, #172, #233). Each bill's payments, in date order,
 * share out its cost (total less recoverable tax) and its recoverable tax in whole cents
 * (src/server/repositories/cash-allocation.ts), so a payment counts only its cost as an expense
 * and a fully paid bill carries exactly its cost and tax. Tax that isn't recoverable (the tax's
 * own Recoverable setting, else the business-wide one) is part of the cost.
 *
 * What is paid beyond the bill's total, over all its payments and whatever the dates, is the
 * step's `excessMinor`: money the supplier owes back, so it is neither cost nor tax (#233). A
 * payment that can't settle its bill (the bill deleted or a draft, or the payment in another
 * currency) is all excess. Freshbos refuses such payments now; this keeps reports right for ones
 * stored earlier. A payment with no known bill is all cost. Deleted payments are left out.
 */
export function allocateBillCash(
  db: DatabaseClient,
  rules: Pick<TaxRules, "recoverable">,
  baseCurrency: string,
): { byBill: Map<string, CashDocument>; byPayment: Map<string, CashStep> } {
  const billRows = new Map<string, BillRow>();
  const totals = new Map<string, { grossMinor: number; netMinor: number }>();
  for (const b of db.select().from(bills).all()) {
    billRows.set(b.sourceId, b);
    const grossMinor = parseMinor(b.amount);
    const recoverableMinor = billTaxes(b.rawJson)
      .filter((t) => rules.recoverable(t.name, b.issueDate))
      .reduce((s, t) => s + t.amountMinor, 0);
    totals.set(b.sourceId, { grossMinor, netMinor: grossMinor - recoverableMinor });
  }
  const grouped = new Map<string, CashEntry[]>();
  const byPayment = new Map<string, CashStep>();
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1) continue;
    const entry = { id: p.sourceId, date: day(p.date), amountMinor: parseMinor(p.amount) };
    if (!Number.isFinite(entry.amountMinor)) entry.amountMinor = 0;
    const bill = p.billSourceId ? billRows.get(p.billSourceId) : undefined;
    if (!bill) {
      byPayment.set(p.sourceId, allocateCash(0, 0, [entry]).steps[0]);
      continue;
    }
    if (!paymentSettlesBill(p, bill, baseCurrency)) {
      // Nothing of it pays the bill: a cap of 0 makes all of it excess.
      byPayment.set(p.sourceId, allocateCash(0, 0, [entry], { capAtTotal: true }).steps[0]);
      continue;
    }
    const list = grouped.get(bill.sourceId) ?? [];
    list.push(entry);
    grouped.set(bill.sourceId, list);
  }
  const byBill = new Map<string, CashDocument>();
  for (const [billId, list] of grouped) {
    const t = totals.get(billId)!;
    const doc = allocateCash(t.grossMinor, t.netMinor, list, { capAtTotal: true });
    byBill.set(billId, doc);
    for (const step of doc.steps) byPayment.set(step.id, step);
  }
  return { byBill, byPayment };
}

/**
 * The part of each bill payment that settles its bill and the part paid beyond it (#233), in minor
 * units, by payment id: what the ledger posts to Accounts Payable and to Supplier Credits. The same
 * cumulative split as the cash basis above, so the reports agree. Deleted payments are left out.
 */
export function billPaymentSettlement(
  db: DatabaseClient,
  baseCurrency: string,
): Map<string, { settledMinor: number; excessMinor: number }> {
  const noTax = { recoverable: () => false };
  const out = new Map<string, { settledMinor: number; excessMinor: number }>();
  for (const [id, step] of allocateBillCash(db, noTax, baseCurrency).byPayment)
    out.set(id, { settledMinor: step.allocatedMinor, excessMinor: step.excessMinor });
  return out;
}

const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);

/** Bills that are in the books: not deleted, not drafts, with an issue date (as the ledger posts them). */
function postedBills(db: DatabaseClient, currency: string, baseCurrency: string) {
  return db
    .select()
    .from(bills)
    .all()
    .filter((b) => isPostedBill(b) && (b.currencyCode || baseCurrency).toUpperCase() === currency);
}

/**
 * Bill payments (not deleted) in `currency` by bill, dated on or before `end`. A payment in another
 * currency than its bill doesn't settle it (#233).
 */
function paidMinorByBill(
  db: DatabaseClient,
  currency: string,
  baseCurrency: string,
  end: string,
): Map<string, number> {
  const paid = new Map<string, number>();
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1 || !p.billSourceId || !p.date) continue;
    if ((p.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
    const d = day(p.date);
    if (d > end) continue;
    paid.set(p.billSourceId, (paid.get(p.billSourceId) ?? 0) + parseMinor(p.amount));
  }
  return paid;
}

/**
 * What each bill still owed at the end of `asOf` (#158): bills issued on or before that day, less
 * the payments dated on or before it. Payments or bills dated later don't change an earlier report,
 * so Accounts Payable Aging agrees with Accounts Payable on the trial balance at any date.
 */
export function billsOutstandingAsOf(
  db: DatabaseClient,
  currency: string,
  baseCurrency: string,
  asOf: string,
): Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> {
  const paid = paidMinorByBill(db, currency, baseCurrency, asOf);
  const out: Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> = [];
  for (const b of postedBills(db, currency, baseCurrency)) {
    if (day(b.issueDate) > asOf) continue;
    const outstandingMinor = parseMinor(b.amount) - (paid.get(b.sourceId) ?? 0);
    if (outstandingMinor > 0) out.push({ bill: b, outstandingMinor });
  }
  return out;
}
