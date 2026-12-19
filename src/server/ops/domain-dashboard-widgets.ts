/**
 * GET /api/dashboard/widgets: what the dashboard page used to work out in the browser from every
 * invoice, payment, expense and time entry (a few hundred megabytes in large books): the currencies
 * and fiscal years in use, whether the business is still empty, Outstanding Invoices in a currency
 * and Spending by category for a currency and fiscal year. Same rules as before
 * (src/shared/receivables.ts, src/shared/uncategorized.ts), and the same records a member sees.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { clients, invoices } from "../../db/schema";
import { fiscalPeriod, fiscalStartOf, fiscalYearDates } from "../../shared/fiscal-year";
import { fromMinor, toMinor } from "../../shared/business";
import { summarizeReceivables } from "../../shared/receivables";
import { UNCATEGORIZED_LABEL, isUncategorizedName } from "../../shared/uncategorized";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { filterVisible, scopedExpensesSql } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const currency = z
  .string()
  .trim()
  .max(10)
  .regex(/^[A-Za-z]{0,10}$/)
  .optional();

export const DashboardWidgetsInput = z.object({
  /** Outstanding Invoices: in this currency (default: the business currency). */
  outstandingCurrency: currency,
  /** Spending: in this currency (default: the business currency). */
  spendingCurrency: currency,
  /** Spending: a fiscal year ("2026", by the year it starts in) or "all". Default: this year. */
  spendingPeriod: z
    .string()
    .trim()
    .regex(/^(\d{4}|all)$/)
    .optional(),
});

/** Months (YYYY-MM) that `column` has, in one statement. */
function monthsOf(ctx: OpContext, table: string, column: string): string[] {
  return (
    ctx.sqlite
      .prepare(
        `SELECT DISTINCT substr(${column}, 1, 7) AS m FROM ${table} WHERE ${column} IS NOT NULL`,
      )
      .all() as Array<{ m: string | null }>
  )
    .map((r) => r.m ?? "")
    .filter((m) => /^\d{4}-\d{2}$/.test(m));
}

export const dashboardWidgets = defineOp({
  access: "session",
  input: DashboardWidgetsInput,
  run: (ctx, input) => {
    const { db } = ctx;
    const info = loadReportBusinessInfo(db);
    const base = info.baseCurrency.toUpperCase();
    const today = businessToday(info);
    // The same fiscal year as the reports (shared/fiscal-year.ts), its start day included.
    const fiscal = fiscalStartOf(info);
    const currentYear = String(fiscalPeriod(today, fiscal).year);

    // Invoices not deleted (archived ones are still owed), as the page listed them.
    const invoiceRows = filterVisible(
      ctx,
      "invoices",
      db
        .select({
          sourceId: invoices.sourceId,
          clientSourceId: invoices.clientSourceId,
          visibilityState: invoices.visibilityState,
          status: invoices.status,
          v3Status: invoices.v3Status,
          displayStatus: invoices.displayStatus,
          paymentStatus: invoices.paymentStatus,
          outstanding: invoices.outstanding,
          amount: invoices.amount,
          currencyCode: invoices.currencyCode,
          dueDate: invoices.dueDate,
          createDate: invoices.createDate,
        })
        .from(invoices)
        .where(sql`coalesce(${invoices.visibilityState}, 0) <> 1`)
        .all(),
    );

    // Expenses not deleted (archived ones still count, as in the Expense Report and Profit and
    // Loss, #352), the ones the member may see, with their parent category (FreshBooks' Spending is
    // "broken down by expense parent category", as the Profit and Loss report rolls them up, #566).
    const own = scopedExpensesSql(ctx, "e");
    const expenseRows = ctx.sqlite
      .prepare(
        `SELECT e.amount, e.currency_code, e.date,
           coalesce(p.source_id, c.source_id) AS category_id,
           coalesce(p.category, c.category) AS category_name
         FROM expenses e
         LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
         LEFT JOIN expense_categories p ON p.source_id = c.parent_source_id
         WHERE coalesce(e.visibility_state, 0) <> 1${own ? ` AND ${own.clause}` : ""}`,
      )
      .all(...(own?.params ?? [])) as Array<{
      amount: string | null;
      currency_code: string | null;
      date: string | null;
      category_id: string | null;
      category_name: string | null;
    }>;

    const activeClients = filterVisible(
      ctx,
      "clients",
      db
        .select({ sourceId: clients.sourceId })
        .from(clients)
        .where(sql`coalesce(${clients.visibilityState}, 0) not in (1, 2)`)
        .all(),
    );

    // Currencies and fiscal years in use (base currency first; this year always offered).
    const currencySet = new Set<string>();
    for (const table of ["invoices", "payments", "expenses"])
      for (const r of ctx.sqlite
        .prepare(`SELECT DISTINCT upper(currency_code) AS c FROM ${table}`)
        .all() as Array<{ c: string | null }>)
        if (r.c) currencySet.add(r.c);
    currencySet.delete(base);
    const currencies = [base, ...Array.from(currencySet).sort()];
    const years = new Set<string>([currentYear]);
    for (const [table, column] of [
      ["invoices", "create_date"],
      ["payments", "date"],
      ["expenses", "date"],
      ["time_entries", "started_at"],
    ] as const)
      for (const m of monthsOf(ctx, table, column)) {
        // A month's first and last day: a fiscal year can start mid-month (December 31).
        const last = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0));
        years.add(String(fiscalPeriod(`${m}-01`, fiscal).year));
        years.add(String(fiscalPeriod(last.toISOString().slice(0, 10), fiscal).year));
      }

    const outstandingCurrency = (input.outstandingCurrency || base).toUpperCase();
    const owed = summarizeReceivables(invoiceRows, {
      currency: outstandingCurrency,
      asOf: today,
      defaultCurrency: base,
    });

    const spendingCurrency = (input.spendingCurrency || base).toUpperCase();
    const period = input.spendingPeriod || currentYear;
    const range = /^\d{4}$/.test(period) ? fiscalYearDates(period, fiscal) : null;
    const byCategory = new Map<string, { name: string; minor: number }>();
    let totalMinor = 0;
    for (const e of expenseRows) {
      if ((e.currency_code || base).toUpperCase() !== spendingCurrency) continue;
      const date = (e.date ?? "").slice(0, 10);
      if (range && (!date || date < range.start || date > range.end)) continue;
      const amount = Number(e.amount ?? 0);
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const named = e.category_name || "";
      // Every kind of uncategorized expense is one slice (#430), as in reports.
      const uncategorized = !named || isUncategorizedName(named);
      const id = uncategorized ? "" : (e.category_id ?? "");
      const slice = byCategory.get(id) ?? {
        name: uncategorized ? UNCATEGORIZED_LABEL : named,
        minor: 0,
      };
      // Thousandths: exact for 2- and 3-decimal currencies alike (#481).
      slice.minor += toMinor(amount, 3);
      byCategory.set(id, slice);
      totalMinor += toMinor(amount, 3);
    }

    return {
      data: {
        today,
        currencies,
        years: Array.from(years).sort((a, b) => b.localeCompare(a)),
        empty: activeClients.length === 0 && invoiceRows.length === 0 && expenseRows.length === 0,
        outstanding: {
          currency: outstandingCurrency,
          total: owed.total,
          overdue: owed.overdue,
          notYetOverdue: owed.notYetOverdue,
          aging: owed.aging,
        },
        spending: {
          currency: spendingCurrency,
          period,
          total: fromMinor(totalMinor, 3),
          // `id` is the parent category's ("" for Uncategorized Expenses).
          categories: Array.from(byCategory, ([id, { name, minor }]) => ({
            id,
            name,
            amount: fromMinor(minor, 3),
          })),
        },
      },
    };
  },
});
