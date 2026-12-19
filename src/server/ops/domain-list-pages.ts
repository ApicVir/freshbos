/**
 * List pages filtered, sorted and paged on the server (large books: tens of thousands of
 * invoices). GET /api/invoices/list reads every invoice as a few columns, applies the list's own
 * rules (src/shared/invoice-list.ts: status, cards, aging, template, dates, search, sort), and sends
 * one page of whole rows, the total, the cards' totals and the four most recent invoices. With
 * `all`, it sends every matching invoice as those few columns (select all, export).
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { clients, invoices, recurringRuns } from "../../db/schema";
import { filterInvoiceList, invoiceListTotals, sortInvoiceList } from "../../shared/invoice-list";
import type { InvoiceListRow } from "../../shared/invoice-list";
import { AGING_RANGES, receivableBalance } from "../../shared/receivables";
import type { AgingKey } from "../../shared/receivables";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { invoiceListRowsByIds } from "../repositories/resources";
import { filterVisible } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const text = z.string().trim().max(200).optional();
const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional();

export const InvoicesPageInput = z.object({
  view: z.enum(["active", "archived", "deleted"]).optional(),
  q: text,
  status: text,
  client: text,
  template: text,
  currency: z.string().trim().max(10).optional(),
  from: isoDate,
  to: isoDate,
  bucket: z.enum(["overdue", "outstanding", "draft"]).optional(),
  aging: z.enum(AGING_RANGES.map((r) => r.key) as [string, ...string[]]).optional(),
  /** The cards' currency (default: the business currency). */
  kpiCurrency: z.string().trim().max(10).optional(),
  sort: z.enum(["client", "dates", "amount"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  /** Every matching invoice, as the few columns the list filters on (select all, export). */
  all: z.boolean().optional(),
});

/** Every invoice the member may see, as the few columns the list needs. */
function invoiceListRows(ctx: OpContext): InvoiceListRow[] {
  const { db } = ctx;
  const names = new Map(
    db
      .select({
        sourceId: clients.sourceId,
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
      })
      .from(clients)
      .all()
      .map((c) => [
        c.sourceId,
        c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          c.sourceId,
      ]),
  );
  const json = (path: string) =>
    sql<unknown>`case when json_valid(${invoices.rawJson}) then json_extract(${invoices.rawJson}, ${path}) end`;
  const rows = db
    .select({
      sourceId: invoices.sourceId,
      clientSourceId: invoices.clientSourceId,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      v3Status: invoices.v3Status,
      displayStatus: invoices.displayStatus,
      paymentStatus: invoices.paymentStatus,
      amount: invoices.amount,
      outstanding: invoices.outstanding,
      currencyCode: invoices.currencyCode,
      createDate: invoices.createDate,
      dueDate: invoices.dueDate,
      visibilityState: invoices.visibilityState,
      description: sql<string | null>`coalesce(
        nullif(trim(case when json_valid(${invoices.rawJson}) then json_extract(${invoices.rawJson}, '$.description') end), ''),
        (select coalesce(nullif(trim(l.description), ''), nullif(trim(l.name), ''))
           from invoice_lines l where l.invoice_source_id = ${invoices.sourceId}
           and coalesce(nullif(trim(l.description), ''), nullif(trim(l.name), '')) is not null
           order by l.position, l.id limit 1))`,
      template: sql<string | null>`coalesce(
        (select r.profile_source_id from ${recurringRuns} r where r.invoice_source_id = ${invoices.sourceId} limit 1),
        cast(${json("$.recurring_profile_source_id")} as text))`,
      depositPercent: sql<unknown>`coalesce(${json("$.depositPercent")}, ${json("$.deposit_percentage")}, ${json("$.deposit_percent")})`,
      depositAmount: sql<unknown>`coalesce(${json("$.depositAmount")}, ${json("$.deposit_amount")})`,
    })
    .from(invoices)
    .all();
  const visible = filterVisible(ctx, "invoices", rows);
  return visible.map(({ template, depositPercent, depositAmount, description, ...r }) => ({
    ...r,
    // The organization saved on the invoice when its client is gone.
    clientName: names.get(r.clientSourceId ?? "") ?? "",
    description: description ?? "",
    recurringProfileSourceId: template ?? null,
    deposit: { percent: depositPercent, amount: depositAmount },
  }));
}

const viewOf = (r: InvoiceListRow) => {
  const v = Number(r.visibilityState ?? 0);
  return v === 1 ? "deleted" : v === 2 ? "archived" : "active";
};

export const invoicesPage = defineOp({
  access: "session",
  input: InvoicesPageInput,
  run: (ctx, input) => {
    const info = loadReportBusinessInfo(ctx.db);
    const base = info.baseCurrency.toUpperCase();
    const today = businessToday(info);
    const view = input.view ?? "active";
    const kpiCurrency = (input.kpiCurrency || base).toUpperCase();
    const all = invoiceListRows(ctx);
    const active = all.filter((r) => viewOf(r) === "active");
    const archivedOwed = all.filter((r) => viewOf(r) === "archived" && receivableBalance(r) > 0);
    const matching = sortInvoiceList(
      filterInvoiceList(
        view === "active" ? active : all.filter((r) => viewOf(r) === view),
        archivedOwed,
        {
          view,
          q: input.q,
          status: input.status,
          client: input.client,
          template: input.template,
          currency: input.currency,
          from: input.from,
          to: input.to,
          bucket: input.bucket,
          aging: (input.aging ?? "") as AgingKey | "",
          kpiCurrency,
          today,
          defaultCurrency: base,
        },
      ),
      input.sort ?? "dates",
      input.dir === "asc" ? 1 : -1,
    );
    if (input.all) return { data: { rows: matching, total: matching.length } };

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 30;
    const page = matching.slice(offset, offset + limit).map((r) => r.sourceId);
    const recent = [...active]
      .sort((a, b) => (b.createDate ?? "").localeCompare(a.createDate ?? ""))
      .slice(0, 4)
      .map((r) => r.sourceId);
    const currencies = Array.from(
      new Set([base, ...all.map((r) => (r.currencyCode || base).toUpperCase())]),
    ).sort();
    return {
      data: {
        rows: invoiceListRowsByIds(ctx.db, page),
        total: matching.length,
        totals: {
          currency: kpiCurrency,
          ...invoiceListTotals(active, archivedOwed, kpiCurrency, today, base),
        },
        currencies,
        recent: invoiceListRowsByIds(ctx.db, recent),
        hasArchived: all.some((r) => viewOf(r) !== "active"),
        today,
      },
    };
  },
});
