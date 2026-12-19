/**
 * Server side of the time-rate rule (src/shared/time-rates.ts): loads the project, service, task,
 * team member and business default rates once and values time entries with `rateForEntry`.
 * Used by generate_invoice, the dashboard's unbilled time and the Time Entry Details report.
 */
import { lineTimeEntryIds } from "../../shared/line-time-entries";
import { isRealIsoDate } from "../../shared/iso-date";
import { sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  clients,
  invoiceLines,
  invoices,
  projects,
  serviceRates,
  tasks,
  timeEntries,
} from "../../db/schema";
import {
  entryHours,
  isFlatRateProject,
  rateForEntry,
  roundingMinutes,
  roundTimeSeconds,
  timeEntryValue,
} from "../../shared/time-rates";
import { readSettings } from "../settings-store";
import { timeInvoiceLines } from "../../shared/time-invoice-lines";
import type { TimeInvoiceEntry } from "../../shared/time-invoice-lines";
import type { TimeInvoiceFormat } from "../../shared/time-entry-times";
import type { EntryRate } from "../../shared/time-rates";
import { loadReportBusinessInfo } from "./business-info";
import { lineAmountIn, toThousandths } from "../../shared/money";
import { memberRateBook } from "./project-member-rates";

export type RateEntry = {
  projectSourceId?: string | null;
  serviceSourceId?: string | null;
  taskSourceId?: string | null;
  identitySourceId?: string | null;
};

type ProjectRow = typeof projects.$inferSelect;

export type TimeRateResolver = {
  rateFor: (te: RateEntry, explicitRate?: number | null) => EntryRate;
  project: (id: string | null | undefined) => ProjectRow | undefined;
  /** The seconds an entry bills: its logged time, rounded up per Settings → Time Tracking. */
  billedSeconds: (seconds: number) => number;
};

/** Settings → Time Tracking → Round time, in minutes (0 = exact time). */
export function timeRoundingMinutes(db: DatabaseClient): number {
  const section = readSettings(db)["time-tracking"] as Record<string, unknown> | undefined;
  return roundingMinutes(section?.roundTo);
}

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(x) ? x : 0;
}

/** Loads every rate once; `rateFor` then values entries without more queries. */
export function timeRateResolver(db: DatabaseClient): TimeRateResolver {
  const businessRate = loadReportBusinessInfo(db).defaultHourlyRate ?? 0;
  const serviceRate = new Map<string, number>();
  for (const r of db.select().from(serviceRates).all()) {
    if (!serviceRate.has(r.serviceSourceId)) serviceRate.set(r.serviceSourceId, n(r.amount));
  }
  const projectById = new Map(
    db
      .select()
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const taskRate = new Map(
    db
      .select()
      .from(tasks)
      .all()
      .map((t) => [t.sourceId, n(t.rateAmount)]),
  );
  // The member's rate on the entry's project (#559), else their profile rate.
  const memberRates = memberRateBook(db);
  const project = (id: string | null | undefined) => (id ? projectById.get(id) : undefined);
  const roundTo = timeRoundingMinutes(db);
  return {
    project,
    billedSeconds: (seconds) => roundTimeSeconds(seconds, roundTo),
    rateFor: (te, explicitRate) => {
      const p = project(te.projectSourceId);
      return rateForEntry({
        project: p
          ? { billingMethod: p.billingMethod, projectType: p.projectType, rate: p.rateAmount }
          : null,
        serviceRate: te.serviceSourceId ? serviceRate.get(te.serviceSourceId) : null,
        taskRate: te.taskSourceId ? taskRate.get(te.taskSourceId) : null,
        teamMemberRate: te.identitySourceId
          ? memberRates.billableRate(te.projectSourceId, te.identitySourceId)
          : null,
        businessRate,
        explicitRate,
      });
    },
  };
}

/**
 * What each billed time entry was actually invoiced for: the amount of the invoice line that lists
 * it (split by seconds when one line lists several entries). Deleted invoices are ignored.
 */
export function invoicedValueByEntry(db: DatabaseClient): Map<string, number> {
  const seconds = new Map(
    db
      .select({ id: timeEntries.sourceId, d: timeEntries.duration })
      .from(timeEntries)
      .all()
      .map((r) => [r.id, n(r.d)]),
  );
  const out = new Map<string, number>();
  const rows = db
    .select({ amount: invoiceLines.amount, entries: invoiceLines.modernTimeEntriesJson })
    .from(invoiceLines)
    .innerJoin(invoices, sql`${invoices.sourceId} = ${invoiceLines.invoiceSourceId}`)
    .where(
      sql`coalesce(${invoices.visibilityState}, 0) <> 1 and ${invoiceLines.modernTimeEntriesJson} is not null`,
    )
    .all();
  for (const r of rows) {
    const ids = lineTimeEntryIds(r.entries);
    if (ids.length === 0) continue;
    const amountCents = Math.round(n(r.amount) * 100);
    const total = ids.reduce((s, id) => s + (seconds.get(id) ?? 0), 0);
    let left = amountCents;
    ids.forEach((id, i) => {
      const share =
        i === ids.length - 1
          ? left
          : total > 0
            ? Math.round((amountCents * (seconds.get(id) ?? 0)) / total)
            : Math.round(amountCents / ids.length);
      left -= share;
      out.set(id, (out.get(id) ?? 0) + share / 100);
    });
  }
  return out;
}

/**
 * Unbilled, billable, stopped time entries, in SQL: years of billed time are most of the table, and
 * reading every row (with its raw JSON) for the dashboard took seconds. Callers still check each row.
 */
const UNBILLED_TIME_SQL = sql`coalesce(${timeEntries.billed}, 0) = 0 and (${timeEntries.billable} is null or ${timeEntries.billable} <> 0) and coalesce(${timeEntries.activeTimer}, 0) = 0`;

export type UnbilledValue = {
  seconds: number;
  amount: number;
  unratedSeconds: number;
  entries: number;
};

type TimeEntryRow = typeof timeEntries.$inferSelect;

export type TimeInvoiceRange = { from: string | null; to: string | null };

/** `dateFrom` / `dateTo` (YYYY-MM-DD, both optional, inclusive), or an error message. */
export function timeInvoiceRange(body: Record<string, unknown>): TimeInvoiceRange | string {
  const read = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const from = read(body.dateFrom);
  const to = read(body.dateTo);
  const ok = (d: string | null) => d === null || isRealIsoDate(d);
  if (!ok(from) || !ok(to)) return "Dates must be in YYYY-MM-DD format";
  if (from && to && from > to) return "The start date must be on or before the end date";
  return { from, to };
}

/** Whether a day (YYYY-MM-DD: a time entry's or an expense's) is in the range. */
export function inTimeInvoiceRange(
  day: string | null | undefined,
  range: TimeInvoiceRange,
): boolean {
  if (!range.from && !range.to) return true;
  const d = String(day ?? "").slice(0, 10);
  return Boolean(d) && (!range.from || d >= range.from) && (!range.to || d <= range.to);
}

/**
 * Unbilled, billable, logged time valued exactly as generate_invoice would bill it: hourly time laid
 * out as the invoice format lays it (detailed: rounded per entry; grouped and simple: per line,
 * src/shared/time-invoice-lines.ts), and each flat-rate project with unbilled time that was never
 * billed at its fixed price, once. Totals and per-project figures (key "" = time with no project).
 */
export function valueUnbilledTime(
  db: DatabaseClient,
  include: (te: TimeEntryRow) => boolean = () => true,
  /**
   * The key time is grouped by in `byProject` (default: its project, "" for none). A flat-rate
   * project's price goes to the key of its time. Time Tracking → Generate Invoice groups by client
   * and project.
   */
  keyOf: (te: TimeEntryRow, rates: TimeRateResolver) => string = (te) => te.projectSourceId ?? "",
  format: TimeInvoiceFormat = "detailed",
): { total: UnbilledValue; byProject: Map<string, UnbilledValue> } {
  const rates = timeRateResolver(db);
  const empty = (): UnbilledValue => ({ seconds: 0, amount: 0, unratedSeconds: 0, entries: 0 });
  const total = empty();
  const byProject = new Map<string, UnbilledValue>();
  // In thousandths: exact for cents, KWD's fils and whole yen (#616).
  const mills = new Map<string, number>();
  let totalMills = 0;
  // The currency time is invoiced in: its client's (or its project's client's), else the base
  // currency, so it is valued as its invoice lines round (whole yen, fils for KWD, #616).
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const clientCurrency = new Map(
    db
      .select({ sourceId: clients.sourceId, currencyCode: clients.currencyCode })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, c.currencyCode || baseCurrency]),
  );
  const currencyOf = (clientSourceId: string | null | undefined) =>
    (clientSourceId && clientCurrency.get(clientSourceId)) || baseCurrency;
  const entryCurrency = (te: TimeEntryRow) =>
    currencyOf(te.clientSourceId ?? rates.project(te.projectSourceId)?.clientSourceId);
  // Flat-rate project → the key its price is counted under.
  const flat = new Map<string, string>();
  // Hourly time per key and currency, valued once laid out as invoice lines.
  const hourly = new Map<string, { key: string; currency: string; entries: TimeInvoiceEntry[] }>();
  for (const te of db.select().from(timeEntries).where(UNBILLED_TIME_SQL).all()) {
    if (te.billed || te.billable === false || te.activeTimer) continue;
    const logged = Number(te.duration ?? 0);
    if (!Number.isFinite(logged) || logged <= 0 || !include(te)) continue;
    const dur = rates.billedSeconds(logged);
    const key = keyOf(te, rates);
    const v = byProject.get(key) ?? empty();
    byProject.set(key, v);
    v.entries += 1;
    v.seconds += dur;
    total.entries += 1;
    total.seconds += dur;
    const { rate, source } = rates.rateFor(te);
    if (source === "flat") {
      if (te.projectSourceId && !flat.has(te.projectSourceId)) flat.set(te.projectSourceId, key);
    } else if (rate > 0) {
      const currency = entryCurrency(te);
      const group = hourly.get(`${key}\u0000${currency}`) ?? { key, currency, entries: [] };
      hourly.set(`${key}\u0000${currency}`, group);
      group.entries.push({
        sourceId: te.sourceId,
        projectSourceId: te.projectSourceId ?? null,
        projectTitle: "",
        groupKey: te.serviceSourceId ?? `task:${te.taskSourceId ?? ""}`,
        serviceName: "",
        rate,
        rateSource: source,
        hours: entryHours(dur),
        date: "",
        note: "",
      });
    } else {
      v.unratedSeconds += dur;
      total.unratedSeconds += dur;
    }
  }
  for (const { key, currency, entries } of hourly.values()) {
    const m = timeInvoiceLines(format, entries, currency).reduce(
      (sum, l) => sum + toThousandths(l.amount),
      0,
    );
    mills.set(key, (mills.get(key) ?? 0) + m);
    totalMills += m;
  }
  for (const [pid, key] of flat) {
    const p = rates.project(pid);
    const balance = p ? flatProjectBalance(p) : 0;
    if (!(balance > 0)) continue;
    // As Generate Invoice bills it: in the currency's decimals (a KWD 1,000.125 price stays).
    const m = toThousandths(lineAmountIn(1, balance, currencyOf(p?.clientSourceId)));
    mills.set(key, (mills.get(key) ?? 0) + m);
    totalMills += m;
  }
  for (const [key, v] of byProject) v.amount = (mills.get(key) ?? 0) / 1000;
  total.amount = totalMills / 1000;
  return { total, byProject };
}

/**
 * What a flat-rate project still bills: its price less what its invoices already bill (0 once that
 * reaches the price). A project switched to Flat Rate after some hourly billing, or whose price was
 * raised after it was invoiced, bills the difference, so the project bills its price in all (#343).
 */
export function flatProjectBalance(p: {
  fixedPriceAmount?: string | null;
  flatRate?: string | null;
  billedAmount?: string | null;
}): number {
  const price = toThousandths(p.fixedPriceAmount ?? p.flatRate ?? 0);
  const billed = toThousandths(p.billedAmount ?? 0);
  return Math.max(0, price - Math.max(0, billed)) / 1000;
}

/**
 * Flat-rate projects ready to bill that have no unbilled time: a price not yet billed in full, not
 * deleted.
 * The price is what the project bills, so it can be invoiced before (or without) any time logged
 * (FreshBooks: a flat-rate project bills its fixed price once). Not dated, so no date range drops it.
 */
export function flatProjectsWithoutTime(db: DatabaseClient): ProjectRow[] {
  const withTime = new Set<string>();
  for (const te of db.select().from(timeEntries).where(UNBILLED_TIME_SQL).all()) {
    if (te.billed || te.billable === false || te.activeTimer || !te.projectSourceId) continue;
    if (Number(te.duration ?? 0) > 0) withTime.add(te.projectSourceId);
  }
  return db
    .select()
    .from(projects)
    .all()
    .filter(
      (p) =>
        isFlatRateProject(p) &&
        p.active !== false &&
        !withTime.has(p.sourceId) &&
        flatProjectBalance(p) > 0,
    );
}

export { timeEntryValue };

/** One service's time on a project, valued (FreshBooks: a project's Services tab, hours and amount). */
export type ServiceAmount = {
  /** Unbilled billable time valued with the same rate rule as generate_invoice. */
  unbilledAmount: number;
  /** Unbilled billable time with no rate (project, service, team member or default). */
  unratedSeconds: number;
  /** What the service's billed time was invoiced for. */
  billedAmount: number;
};

/**
 * Each service's amounts on one project, keyed by service id ("" = no service). A flat-rate
 * project's time has no hourly value, so it isn't valued here (the flat price bills the project).
 */
export function projectServiceAmounts(
  db: DatabaseClient,
  projectSourceId: string,
): Record<string, ServiceAmount> {
  const out: Record<string, ServiceAmount> = {};
  const entry = (key: string) =>
    (out[key] ??= { unbilledAmount: 0, unratedSeconds: 0, billedAmount: 0 });
  const isFlat = timeRateResolver(db).rateFor({ projectSourceId }).source === "flat";
  if (!isFlat) {
    const { byProject } = valueUnbilledTime(
      db,
      (te) => te.projectSourceId === projectSourceId,
      (te) => te.serviceSourceId ?? "",
    );
    for (const [key, v] of byProject) {
      const e = entry(key);
      e.unbilledAmount = v.amount;
      e.unratedSeconds = v.unratedSeconds;
    }
  }
  const invoiced = invoicedValueByEntry(db);
  const billedCents = new Map<string, number>();
  for (const te of db
    .select({
      sourceId: timeEntries.sourceId,
      serviceSourceId: timeEntries.serviceSourceId,
      billed: timeEntries.billed,
    })
    .from(timeEntries)
    .where(sql`${timeEntries.projectSourceId} = ${projectSourceId}`)
    .all()) {
    if (!te.billed) continue;
    const value = invoiced.get(te.sourceId);
    if (value === undefined) continue;
    const key = te.serviceSourceId ?? "";
    billedCents.set(key, (billedCents.get(key) ?? 0) + Math.round(value * 100));
  }
  for (const [key, cents] of billedCents) entry(key).billedAmount = cents / 100;
  return out;
}
