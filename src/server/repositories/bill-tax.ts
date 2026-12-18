/**
 * Tax on vendor bills (#160). A bill keeps its subtotal and tax separately, the way FreshBooks
 * does: each line has up to two taxes (`tax_name1`, `tax_percent1`, `tax_amount1`, ...) and the
 * bill has `tax_amount` and `total_amount`. Bills entered in Freshbos store the same shape in
 * their raw JSON, so bills imported from FreshBooks and bills made here are read the same way.
 *
 * The bill posts like a paid expense: the cost (subtotal) to the expense account, the recoverable
 * tax to Sales Taxes, and the total to Accounts Payable.
 */
import type { DatabaseClient } from "../../db/client";
import { billPayments, bills } from "../../db/schema";
import { formatMinor, parseMinor, percentOfMinor } from "../../shared/money";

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

/**
 * For bills with recoverable tax: the share of the total that is cost (subtotal / total), so a
 * cash-basis payment counts only its cost as an expense. Empty when expense tax isn't recoverable
 * (the tax is part of the cost then).
 */
export function billCostShares(db: DatabaseClient, taxRecoverable: boolean): Map<string, number> {
  const shares = new Map<string, number>();
  if (!taxRecoverable) return shares;
  for (const b of db
    .select({ sourceId: bills.sourceId, amount: bills.amount, rawJson: bills.rawJson })
    .from(bills)
    .all()) {
    const totalMinor = parseMinor(b.amount);
    const taxMinor = billTaxMinor(b.rawJson);
    if (taxMinor === 0 || totalMinor <= 0) continue;
    shares.set(b.sourceId, (totalMinor - taxMinor) / totalMinor);
  }
  return shares;
}

const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);

/** Bills that are in the books: not deleted, not drafts, with an issue date (as the ledger posts them). */
function postedBills(db: DatabaseClient, currency: string, baseCurrency: string) {
  return db
    .select()
    .from(bills)
    .all()
    .filter(
      (b) =>
        b.visibilityState !== 1 &&
        Boolean(b.issueDate) &&
        (b.status ?? "").toLowerCase() !== "draft" &&
        (b.currencyCode || baseCurrency).toUpperCase() === currency,
    );
}

/** Bill payments (not deleted) by bill, dated on or before `end` and, when given, on or after `start`. */
function paidMinorByBill(db: DatabaseClient, end: string, start?: string): Map<string, number> {
  const paid = new Map<string, number>();
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1 || !p.billSourceId || !p.date) continue;
    const d = day(p.date);
    if (d > end || (start && d < start)) continue;
    paid.set(p.billSourceId, (paid.get(p.billSourceId) ?? 0) + parseMinor(p.amount));
  }
  return paid;
}

/**
 * Tax paid on bills for the Sales Tax Summary (#160), by tax. Accrual: bills issued in the period.
 * Cash: each bill's tax scaled by the share of the bill paid in the period.
 */
export function billTaxesForPeriod(
  db: DatabaseClient,
  currency: string,
  baseCurrency: string,
  period: { start: string; end: string },
  cash: boolean,
): Array<{ name: string; percent: string | null; amount: number }> {
  const paidInPeriod = cash ? paidMinorByBill(db, period.end, period.start) : null;
  const out: Array<{ name: string; percent: string | null; amount: number }> = [];
  for (const b of postedBills(db, currency, baseCurrency)) {
    let weight = 1;
    if (paidInPeriod) {
      const totalMinor = parseMinor(b.amount);
      const paid = paidInPeriod.get(b.sourceId) ?? 0;
      if (paid === 0 || totalMinor <= 0) continue;
      weight = Math.min(1, paid / totalMinor);
    } else {
      const d = day(b.issueDate);
      if (d < period.start || d > period.end) continue;
    }
    for (const t of billTaxes(b.rawJson)) {
      out.push({
        name: t.name,
        percent: t.percent,
        amount: Number(formatMinor(Math.round(t.amountMinor * weight))),
      });
    }
  }
  return out;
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
  const paid = paidMinorByBill(db, asOf);
  const out: Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> = [];
  for (const b of postedBills(db, currency, baseCurrency)) {
    if (day(b.issueDate) > asOf) continue;
    const outstandingMinor = parseMinor(b.amount) - (paid.get(b.sourceId) ?? 0);
    if (outstandingMinor > 0) out.push({ bill: b, outstandingMinor });
  }
  return out;
}
