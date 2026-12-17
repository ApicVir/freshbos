// Project helpers: read first-class project columns (rawJson is only import provenance)
// and generate invoices from projects correctly (flat-rate vs hourly).
import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { fromMinor, toMinor } from "../../../shared/business";
import {
  apiGet,
  useCreateResource,
  type ClientRow,
  type ExpenseRow,
  type GenericRow,
  type InvoiceRow,
  type Raw,
} from "../../lib/api";

/** Project list/detail rows include these columns from the projects table. */
type ProjectCols = {
  projectType?: string | null;
  billingMethod?: string | null;
  fixedPriceAmount?: string | null;
  rateAmount?: string | null;
  flatRate?: string | null;
  budget?: string | number | null;
  internal?: boolean | number | null;
  projectManagerId?: string | null;
  billedAmount?: string | null;
  billedStatus?: string | null;
  loggedDuration?: number | null;
  description?: string | null;
};

function cols(p: GenericRow): ProjectCols {
  return p as unknown as ProjectCols;
}

function raw(p: GenericRow): Raw {
  return (p.rawJson ?? {}) as Raw;
}

function firstNumber(...values: unknown[]): number {
  for (const v of values) {
    if (v === null || v === undefined || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function projectClientId(p: GenericRow): string {
  return String(p.clientSourceId ?? raw(p).client_id ?? "");
}

export function projectIsInternal(p: GenericRow): boolean {
  return Boolean(cols(p).internal ?? raw(p).internal);
}

/** True for flat-rate (fixed price) projects. */
export function projectIsFlatRate(p: GenericRow): boolean {
  const type = String(cols(p).projectType ?? raw(p).project_type ?? "").toLowerCase();
  return type === "fixed_price" || type === "flat_rate";
}

export function projectFixedPrice(p: GenericRow): number {
  const r = raw(p);
  return firstNumber(cols(p).fixedPriceAmount, cols(p).flatRate, r.fixed_price);
}

export function projectHourlyRate(p: GenericRow): number {
  return firstNumber(cols(p).rateAmount, raw(p).rate);
}

/** Budget in seconds (FreshBooks stores project budgets as seconds). */
export function projectBudgetSeconds(p: GenericRow): number {
  return firstNumber(cols(p).budget, raw(p).budget);
}

export function projectBilledAmount(p: GenericRow): number {
  return firstNumber(cols(p).billedAmount, raw(p).billed_amount);
}

export function projectLoggedSeconds(p: GenericRow): number {
  return firstNumber(cols(p).loggedDuration, raw(p).logged_duration);
}

export function projectManagerId(p: GenericRow): string {
  return String(cols(p).projectManagerId ?? raw(p).project_manager_id ?? "");
}

export function projectDueDate(p: GenericRow): string {
  return String(p.dueDate ?? raw(p).due_date ?? "");
}

export function projectDescription(p: GenericRow): string {
  return String(cols(p).description ?? raw(p).description ?? "");
}

// ---- time entry accessors (columns first, raw fallback) ----
type EntryCols = {
  serviceSourceId?: string | null;
  identitySourceId?: string | null;
  duration?: number | null;
  billed?: boolean | number | null;
  billable?: boolean | number | null;
  note?: string | null;
  startedAt?: string | null;
  localStartedAt?: string | null;
};

function ecols(e: GenericRow): EntryCols {
  return e as unknown as EntryCols;
}

export function entryProjectId(e: GenericRow): string {
  return String(e.projectSourceId ?? raw(e).project_id ?? "");
}

export function entryServiceId(e: GenericRow): string {
  return String(ecols(e).serviceSourceId ?? raw(e).service_id ?? "");
}

export function entryIdentityId(e: GenericRow): string {
  return String(ecols(e).identitySourceId ?? raw(e).identity_id ?? "");
}

export function entrySeconds(e: GenericRow): number {
  return firstNumber(ecols(e).duration, raw(e).duration, e.amount);
}

export function entryIsBilled(e: GenericRow): boolean {
  return Boolean(ecols(e).billed ?? raw(e).billed) || e.status === "billed";
}

export function entryIsBillable(e: GenericRow): boolean {
  const b = ecols(e).billable ?? raw(e).billable;
  return b !== false && b !== 0 && e.status !== "non-billable";
}

export function entryNote(e: GenericRow): string {
  return String(ecols(e).note ?? raw(e).note ?? "");
}

export function entryDate(e: GenericRow): string {
  const r = raw(e);
  return String(ecols(e).localStartedAt ?? r.local_started_at ?? ecols(e).startedAt ?? e.startDate ?? r.started_at ?? "").slice(0, 10);
}

/** Expense list rows (GET /api/expenses) carry these columns too. */
type ExpenseCols = ExpenseRow & {
  project_source_id?: string | null;
  invoice_source_id?: string | null;
  markup_percent?: string | null;
};

/**
 * One invoice line per unbilled billable expense of the project in the invoice currency: the
 * expense total plus its markup. The server marks each expense billed when the invoice is created.
 */
export function billableExpenseLines(expenses: ExpenseRow[], projectSourceId: string, currency: string) {
  const rows = (expenses as ExpenseCols[]).filter(
    (e) =>
      String(e.project_source_id ?? "") === projectSourceId &&
      Boolean(e.billable) &&
      Number(e.visibility_state ?? 0) === 0 &&
      Number(e.status ?? 0) < 2 &&
      !e.invoice_source_id,
  );
  const inCurrency = rows.filter((e) => String(e.currency_code ?? currency).toUpperCase() === currency.toUpperCase());
  const lines = inCurrency.map((e) => {
    const markup = Number(e.markup_percent ?? 0) || 0;
    const total = fromMinor(Math.round(toMinor(e.amount ?? 0) * (1 + markup / 100)));
    return {
      name: e.vendor || e.category_name || "Expense",
      description: [e.date, e.notes, markup > 0 ? `incl. ${markup}% markup` : ""].filter(Boolean).join(" · "),
      qty: 1,
      unitCost: total,
      modernTimeEntries: [] as string[],
      expenseSourceId: String(e.source_id ?? e.sourceId ?? ""),
    };
  });
  return { lines, otherCurrency: rows.length - inCurrency.length };
}

/** Exact hours for an invoice line (4 decimals = sub-second precision), so the amount matches the logged time. */
export const lineHours = (sec: number) => Math.round((sec / 3600) * 10000) / 10000;
const displayHours = (sec: number) => Math.round((sec / 3600) * 100) / 100;

/**
 * Generate a draft invoice for a project.
 * - Flat-rate projects bill one line for the fixed price.
 * - Hourly projects bill unbilled, billable time at the project rate (or each service's rate).
 * Each line lists its time entries (modernTimeEntries); the server marks those entries billed and links
 * them to the new invoice in the same request, so time can't be invoiced twice.
 */
export function useProjectInvoicing(opts: {
  clients: ClientRow[] | undefined;
  services: GenericRow[] | undefined;
  baseCurrency: string;
  today: string;
  toast: (msg: string, kind?: "default" | "success" | "error") => void;
}) {
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { clients, services, baseCurrency, today, toast } = opts;

  const generate = useCallback(
    async (project: GenericRow, projectEntries: GenericRow[]): Promise<string | null> => {
      const title = project.title ?? "Project";
      const clientId = projectClientId(project);
      if (!clientId || projectIsInternal(project)) {
        toast("Assign a client to this project before invoicing it.", "error");
        return null;
      }
      const client = (clients ?? []).find((c) => c.sourceId === clientId);
      if (!client) {
        toast("This project's client no longer exists. Edit the project and choose a client.", "error");
        return null;
      }
      const currency = client.currencyCode || baseCurrency;
      const unbilled = projectEntries.filter(
        (e) => !entryIsBilled(e) && entryIsBillable(e) && entrySeconds(e) > 0,
      );

      let expenseLines: ReturnType<typeof billableExpenseLines>;
      try {
        const res = await apiGet<{ data: ExpenseRow[] }>("/api/expenses");
        expenseLines = billableExpenseLines(res.data ?? [], project.sourceId, currency);
      } catch (err) {
        toast(`Could not load the project's expenses: ${err instanceof Error ? err.message : String(err)}`, "error");
        return null;
      }

      let lines: Array<{
        name: string;
        description: string;
        qty: number;
        unitCost: number;
        modernTimeEntries: string[];
        expenseSourceId?: string;
      }>;
      if (projectIsFlatRate(project)) {
        const price = projectFixedPrice(project);
        if (price <= 0) {
          toast("Set a flat-rate price on this project before invoicing it.", "error");
          return null;
        }
        const already = projectBilledAmount(project);
        if (already > 0 && !window.confirm(`"${title}" has already been billed ${already.toFixed(2)} ${currency}. Bill the full flat rate again?`)) {
          return null;
        }
        // Logged time is covered by the fixed price: link it so it is marked billed too.
        lines = [
          {
            name: title,
            description: "Flat-rate project",
            qty: 1,
            unitCost: price,
            modernTimeEntries: unbilled.map((e) => e.sourceId),
          },
        ];
      } else {
        if (unbilled.length === 0 && expenseLines.lines.length === 0) {
          toast("There is no unbilled billable time or expense on this project.", "error");
          return null;
        }
        const projectRate = projectHourlyRate(project);
        const serviceRate = new Map<string, number>();
        const serviceName = new Map<string, string>();
        for (const s of services ?? []) {
          serviceRate.set(String(s.sourceId), firstNumber((s as unknown as { rate?: unknown }).rate, s.amount));
          serviceName.set(String(s.sourceId), s.title ?? "");
        }
        // Group by service so each line has a single rate.
        const groups = new Map<string, { sec: number; ids: string[] }>();
        for (const e of unbilled) {
          const sid = entryServiceId(e);
          const g = groups.get(sid) ?? { sec: 0, ids: [] };
          g.sec += entrySeconds(e);
          g.ids.push(e.sourceId);
          groups.set(sid, g);
        }
        lines = [];
        for (const [sid, { sec, ids }] of groups) {
          const rate = projectRate > 0 ? projectRate : (serviceRate.get(sid) ?? 0);
          if (rate <= 0) {
            toast("Set an hourly rate on this project (or on its services) before invoicing it.", "error");
            return null;
          }
          const svc = sid ? serviceName.get(sid) : "";
          lines.push({
            name: svc ? `${title} — ${svc}` : title,
            description: `${displayHours(sec)} hours of logged time`,
            qty: lineHours(sec),
            unitCost: rate,
            modernTimeEntries: ids,
          });
        }
      }

      lines.push(...expenseLines.lines);

      setBusy(true);
      let invId: string | undefined;
      try {
        const res = await createInvoice.mutateAsync({
          clientSourceId: clientId,
          currencyCode: currency,
          createDate: today,
          lines,
        });
        invId = res.data?.sourceId;
      } catch (err) {
        setBusy(false);
        toast(`Could not create invoice: ${err instanceof Error ? err.message : String(err)}`, "error");
        return null;
      }

      setBusy(false);
      await qc.invalidateQueries({ queryKey: ["resources", "timeEntries"] });
      await qc.invalidateQueries({ queryKey: ["resources", "projects"] });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      const n = expenseLines.lines.length;
      const skipped = expenseLines.otherCurrency;
      toast(
        `Draft invoice created for ${title}${n ? ` with ${n} billable expense${n === 1 ? "" : "s"}` : ""}` +
          (skipped ? `. ${skipped} expense${skipped === 1 ? " is" : "s are"} in another currency and ${skipped === 1 ? "was" : "were"} left off.` : ""),
        "success",
      );
      return invId ?? null;
    },
    [clients, services, baseCurrency, today, toast, createInvoice, qc],
  );

  return { generate, busy };
}
