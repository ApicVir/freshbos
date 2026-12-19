// Dashboard figures that come from the server's report engine, so the dashboard and
// the reports always agree (income net of tax, same expense rules, same periods).
import { useQuery } from "@tanstack/react-query";
import { apiGet } from "../../lib/api";
import { fiscalYearDates, periodMonths } from "../../../shared/fiscal-year";
import type { FiscalStart } from "../../../shared/fiscal-year";

const CALENDAR: FiscalStart = { month: 1, day: 1 };

type ReportRowLite = {
  label: string;
  cells: Array<string | number>;
  kind?: string;
  clickable?: boolean;
};
export type ReportLite = { rows: ReportRowLite[]; currency: string };

/** Query string for fiscal year `year` (the year it starts in). */
function yearQuery(
  year: string,
  currency: string,
  fiscal: FiscalStart,
  extra: Record<string, string> = {},
) {
  const qs = new URLSearchParams({ ...fiscalYearDates(year, fiscal), currency, ...extra });
  return qs.toString();
}

const num = (v: unknown) => {
  const x = typeof v === "number" ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** Twelve monthly values plus the total for a row of a full-year report (empty when missing). */
function monthly(row: ReportRowLite | undefined): { months: number[]; total: number } {
  if (!row) return { months: new Array(12).fill(0), total: 0 };
  const months = row.cells.slice(0, 12).map(num);
  while (months.length < 12) months.push(0);
  return { months, total: num(row.cells[row.cells.length - 1]) };
}

/** The twelve months of fiscal year `year`, as the Profit and Loss report's columns. */
export function fiscalMonths(year: string | number, fiscal: FiscalStart) {
  const r = fiscalYearDates(year, fiscal);
  return periodMonths(r.start, r.end) ?? [];
}

export type DashboardProfitLoss = {
  months: Array<{ label: string; income: number; expenses: number; net: number }>;
  totalIncome: number;
  totalExpenses: number;
  netProfit: number;
};

export function useProfitLossYear(
  year: string,
  currency: string,
  method: "accrual" | "cash",
  fiscal: FiscalStart = CALENDAR,
) {
  return useQuery({
    queryKey: ["dashboard-pl", year, currency, method, fiscal.month, fiscal.day],
    enabled: Boolean(year && currency),
    queryFn: async (): Promise<DashboardProfitLoss> => {
      const report = await apiGet<ReportLite>(
        `/api/reports/profit-loss?${yearQuery(year, currency, fiscal, { method })}`,
      );
      const find = (pred: (r: ReportRowLite) => boolean) => report.rows.find(pred);
      const income = monthly(find((r) => r.label === "Total Income"));
      const cogs = monthly(find((r) => r.label === "Cost of Goods Sold"));
      const expenses = monthly(find((r) => r.label === "Total Expenses"));
      const net = monthly(find((r) => r.kind === "total" && r.label.startsWith("Net Profit")));
      return {
        // The report's monthly columns (shared/fiscal-year.ts periodMonths), in order.
        months: fiscalMonths(year, fiscal).map(({ label }, i) => ({
          label,
          income: income.months[i],
          expenses: cogs.months[i] + expenses.months[i],
          net: net.months[i],
        })),
        totalIncome: income.total,
        totalExpenses: cogs.total + expenses.total,
        netProfit: net.total,
      };
    },
  });
}

export type RevenueStream = { name: string; amount: number; pct: number; other?: boolean };

/**
 * The top `count` rows by amount, then one "Other" row for the rest, so the rows add up to `total`
 * (a donut has no gap, and the percentages are of the report's total). `pct` is of `total`.
 */
export function topWithOther<T extends { name: string; amount: number }>(
  rows: T[],
  total: number,
  count: number,
): Array<{ name: string; amount: number; pct: number; other?: boolean }> {
  const sorted = [...rows].sort((a, b) => b.amount - a.amount);
  const top = sorted.slice(0, count);
  const pct = (amount: number) => (total > 0 ? (amount / total) * 100 : 0);
  const out: Array<{ name: string; amount: number; pct: number; other?: boolean }> = top.map(
    (r) => ({ name: r.name, amount: r.amount, pct: pct(r.amount) }),
  );
  const topMinor = top.reduce((sum, r) => sum + Math.round(r.amount * 1000), 0);
  const restMinor = Math.round(total * 1000) - topMinor;
  if (sorted.length > count && restMinor !== 0) {
    const rest = restMinor / 1000;
    out.push({ name: "Other", amount: rest, pct: pct(rest), other: true });
  }
  return out;
}

/**
 * Revenue Streams: the Revenue by Client report for the Profit and Loss card's year, currency and
 * accounting method. Percentages are of the report's Total Revenue (a client whose credit notes
 * leave them below zero still counts in it), and the clients past the top five are one "Other" row
 * (#352).
 */
export function useRevenueStreams(
  year: string,
  currency: string,
  fiscal: FiscalStart = CALENDAR,
  method: "accrual" | "cash" = "accrual",
) {
  return useQuery({
    queryKey: ["dashboard-revenue-streams", year, currency, method, fiscal.month, fiscal.day],
    enabled: Boolean(year && currency),
    queryFn: async (): Promise<{ list: RevenueStream[]; total: number }> => {
      const report = await apiGet<ReportLite>(
        `/api/reports/revenue-by-client?${yearQuery(year, currency, fiscal, { method })}`,
      );
      return revenueStreamsOf(report);
    },
  });
}

/** Revenue Streams from a Revenue by Client report (see useRevenueStreams). */
export function revenueStreamsOf(report: ReportLite): { list: RevenueStream[]; total: number } {
  const clients = report.rows
    // Each client, and the report's Other Income row (income with no client).
    .filter((r) => r.kind === "line")
    .map((r) => ({ name: r.label, amount: num(r.cells[r.cells.length - 1]) }));
  const totalRow = report.rows.find((r) => r.kind === "total" && /^Total Revenue/.test(r.label));
  const total = totalRow
    ? num(totalRow.cells[totalRow.cells.length - 1])
    : clients.reduce((s, r) => s + r.amount, 0);
  const list = topWithOther(
    clients.filter((r) => r.amount > 0),
    total,
    5,
  );
  return { list, total };
}
