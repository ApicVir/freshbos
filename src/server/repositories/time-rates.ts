/**
 * Server side of the time-rate rule (src/shared/time-rates.ts): loads the project, service, task,
 * team member and business default rates once and values time entries with `rateForEntry`.
 * Used by generate_invoice, the dashboard's unbilled time and the Time Entry Details report.
 */
import { sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoiceLines, invoices, projects, serviceRates, tasks, timeEntries } from "../../db/schema";
import { listTeamMembers } from "../services/auth-service";
import { rateForEntry, timeEntryValue, type EntryRate } from "../../shared/time-rates";
import { loadReportBusinessInfo } from "./business-info";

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
};

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(x) ? x : 0;
}

export function loadTeamMemberRates(db: DatabaseClient): Map<string, number> {
  const rates = new Map<string, number>();
  try {
    for (const m of listTeamMembers(db)) {
      if (!(m.billableRate > 0)) continue;
      if (m.userSourceId) rates.set(m.userSourceId, m.billableRate);
      if (m.sourceId && !rates.has(m.sourceId)) rates.set(m.sourceId, m.billableRate);
    }
  } catch {
    // No team tables yet (fresh install): no member rates.
  }
  return rates;
}

/** Loads every rate once; `rateFor` then values entries without more queries. */
export function timeRateResolver(db: DatabaseClient): TimeRateResolver {
  const businessRate = loadReportBusinessInfo(db).defaultHourlyRate ?? 0;
  const serviceRate = new Map<string, number>();
  for (const r of db.select().from(serviceRates).all()) {
    if (!serviceRate.has(r.serviceSourceId)) serviceRate.set(r.serviceSourceId, n(r.amount));
  }
  const projectById = new Map(db.select().from(projects).all().map((p) => [p.sourceId, p]));
  const taskRate = new Map(db.select().from(tasks).all().map((t) => [t.sourceId, n(t.rateAmount)]));
  const memberRate = loadTeamMemberRates(db);
  const project = (id: string | null | undefined) => (id ? projectById.get(id) : undefined);
  return {
    project,
    rateFor: (te, explicitRate) => {
      const p = project(te.projectSourceId);
      return rateForEntry({
        project: p ? { billingMethod: p.billingMethod, projectType: p.projectType, rate: p.rateAmount } : null,
        serviceRate: te.serviceSourceId ? serviceRate.get(te.serviceSourceId) : null,
        taskRate: te.taskSourceId ? taskRate.get(te.taskSourceId) : null,
        teamMemberRate: te.identitySourceId ? memberRate.get(te.identitySourceId) : null,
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
  const seconds = new Map(db.select({ id: timeEntries.sourceId, d: timeEntries.duration }).from(timeEntries).all().map((r) => [r.id, n(r.d)]));
  const out = new Map<string, number>();
  const rows = db
    .select({ amount: invoiceLines.amount, entries: invoiceLines.modernTimeEntriesJson })
    .from(invoiceLines)
    .innerJoin(invoices, sql`${invoices.sourceId} = ${invoiceLines.invoiceSourceId}`)
    .where(sql`coalesce(${invoices.visibilityState}, 0) <> 1 and ${invoiceLines.modernTimeEntriesJson} is not null`)
    .all();
  for (const r of rows) {
    const ids = Array.isArray(r.entries) ? (r.entries as unknown[]).map(String) : [];
    if (ids.length === 0) continue;
    const amountCents = Math.round(n(r.amount) * 100);
    const total = ids.reduce((s, id) => s + (seconds.get(id) ?? 0), 0);
    let left = amountCents;
    ids.forEach((id, i) => {
      const share = i === ids.length - 1 ? left : total > 0 ? Math.round((amountCents * (seconds.get(id) ?? 0)) / total) : Math.round(amountCents / ids.length);
      left -= share;
      out.set(id, (out.get(id) ?? 0) + share / 100);
    });
  }
  return out;
}

export { timeEntryValue };
