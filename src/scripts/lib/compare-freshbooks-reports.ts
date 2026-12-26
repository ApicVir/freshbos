import type Database from "better-sqlite3";
import type { DatabaseClient } from "../../db/client";
import { money, stringOrNull } from "../../importers/context";
import { loadReportBusinessInfo } from "../../server/repositories/business-info";
import { loadTaxRules } from "../../server/repositories/account-mapping";
import { loadExpenseTaxSplit } from "../../server/repositories/tax-lines";
import { billTaxes, isPostedBill } from "../../server/repositories/bill-tax";
import { runReport } from "../../server/repositories/reports";
import type { Params, Report } from "../../server/repositories/reports";
import { bills, expenses, taxes } from "../../db/schema";
import { formatMinor, moneyDecimals, parseMinor } from "../../shared/money";

export type ComparedReportType =
  | "tax-summary"
  | "profit-loss"
  | "trial-balance"
  | "payments-collected"
  | "invoice-details";

export type DifferenceCategory =
  | "bosbooks_bug"
  | "import_bug"
  | "intentional_difference"
  | "not_explained_yet";

export type ReportDifference = {
  reportType: ComparedReportType;
  runSourceId: string;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  line: string;
  /** Redacted line identifier safe for public/external sharing (no names or invoice numbers). */
  shareableLine: string;
  freshBooksAmount: string;
  bosBooksAmount: string;
  /** BosBooks minus FreshBooks, formatted with explicit sign (+/-). */
  delta: string;
  deltaMinor: number;
  category: DifferenceCategory;
  reason: string;
};

export type ComparedReportRun = {
  reportType: ComparedReportType;
  freshBooksEndpointId: string;
  runSourceId: string;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  linesCompared: number;
  differences: ReportDifference[];
};

export type ComparisonResult = {
  reports: ComparedReportRun[];
  differences: ReportDifference[];
};

export type CompareOptions = {
  reportTypes?: ComparedReportType[];
  /** Override for testing BosBooks report divergences. */
  runReportFn?: (db: DatabaseClient, type: string, params: Params) => Report;
};

const REPORT_ORDER: Array<{ fbType: string; bbType: ComparedReportType }> = [
  { fbType: "report:taxsummary", bbType: "tax-summary" },
  { fbType: "report:profitloss_entity", bbType: "profit-loss" },
  { fbType: "report:trial_balance", bbType: "trial-balance" },
  { fbType: "report:payments_collected", bbType: "payments-collected" },
  { fbType: "report:invoice_details", bbType: "invoice-details" },
];

type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson(raw: string): JsonRecord {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function unwrapReport(raw: JsonRecord): JsonRecord {
  if (isRecord(raw.response)) {
    const resp = raw.response;
    if (isRecord(resp.result)) {
      for (const k of [
        "taxsummary",
        "profitloss",
        "payments_collected",
        "trial_balance",
        "invoice_details",
        "report",
      ]) {
        if (isRecord(resp.result[k])) return resp.result[k] as JsonRecord;
      }
      return resp.result;
    }
    return resp;
  }
  return raw;
}

function moneyToMinor(value: unknown, decimals: number): number {
  if (typeof value === "number") return parseMinor(String(value), decimals);
  if (typeof value === "string") return parseMinor(value, decimals);
  if (isRecord(value)) {
    if ("total" in value) return moneyToMinor(value.total, decimals);
    return parseMinor(money(value).amount, decimals);
  }
  return 0;
}

function signedDelta(diffMinor: number, decimals: number): string {
  const abs = formatMinor(Math.abs(diffMinor), decimals);
  return diffMinor > 0 ? `+${abs}` : diffMinor < 0 ? `-${abs}` : abs;
}

function normLabel(value: string): string {
  return value
    .replace(/\s*\(#[^)]*\)\s*$/, "")
    .replace(/\s*\(\d+(?:-\d+)?\)\s*$/, "")
    .replace(/\s*\([A-Z]{3}\)\s*$/, "")
    .trim()
    .toLowerCase();
}

function inRange(date: string | null | undefined, start: string, end: string): boolean {
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= start && d <= end;
}

class Redactor {
  private readonly maps = new Map<string, Map<string, string>>();

  alias(kind: string, value: string): string {
    const key = value.trim().toLowerCase();
    let map = this.maps.get(kind);
    if (!map) {
      map = new Map();
      this.maps.set(kind, map);
    }
    const existing = map.get(key);
    if (existing) return existing;
    const label = `${kind} #${map.size + 1}`;
    map.set(key, label);
    return label;
  }
}

type ImportAudit = {
  invoiceMismatchCount: number;
  paymentMismatchCount: number;
  expenseMismatchCount: number;
  missingExpenseTaxAmountCount: number;
  hasLocalRecords: boolean;
  directInvoiceTotalMinor: number;
  directPaymentTotalMinor: number;
};

function auditPeriodRecords(
  sqlite: Database.Database,
  period: { start: string; end: string },
  currency: string,
  baseCurrency: string,
): ImportAudit {
  const decimals = moneyDecimals(currency);
  const codeOf = (c: string | null | undefined) =>
    c?.trim() ? c.trim().toUpperCase() : baseCurrency;

  const fbInvoices = new Map<string, JsonRecord>();
  for (const r of sqlite
    .prepare("SELECT source_id, raw_json FROM source_records WHERE endpoint_id = 'invoices'")
    .all() as Array<{ source_id: string; raw_json: string }>) {
    fbInvoices.set(r.source_id, parseJson(r.raw_json));
  }
  const fbPayments = new Map<string, JsonRecord>();
  for (const r of sqlite
    .prepare("SELECT source_id, raw_json FROM source_records WHERE endpoint_id = 'payments'")
    .all() as Array<{ source_id: string; raw_json: string }>) {
    fbPayments.set(r.source_id, parseJson(r.raw_json));
  }
  const fbExpenses = new Map<string, JsonRecord>();
  for (const r of sqlite
    .prepare("SELECT source_id, raw_json FROM source_records WHERE endpoint_id = 'expenses'")
    .all() as Array<{ source_id: string; raw_json: string }>) {
    fbExpenses.set(r.source_id, parseJson(r.raw_json));
  }

  let invoiceMismatchCount = 0;
  let paymentMismatchCount = 0;
  let expenseMismatchCount = 0;
  let missingExpenseTaxAmountCount = 0;
  let hasLocalRecords = false;
  let directInvoiceTotalMinor = 0;
  let directPaymentTotalMinor = 0;

  const bbInvoices = sqlite
    .prepare(
      "SELECT source_id, create_date, currency_code, amount, status, visibility_state FROM invoices",
    )
    .all() as Array<{
    source_id: string;
    create_date: string | null;
    currency_code: string | null;
    amount: string | null;
    status: string | null;
    visibility_state: number | null;
  }>;
  const bbInvMap = new Map(bbInvoices.map((r) => [r.source_id, r]));

  for (const inv of bbInvoices) {
    if (
      inv.visibility_state !== 1 &&
      codeOf(inv.currency_code) === currency &&
      inRange(inv.create_date, period.start, period.end)
    ) {
      const st = (inv.status ?? "").toLowerCase();
      if (st !== "draft" && st !== "1") {
        directInvoiceTotalMinor += parseMinor(inv.amount, decimals);
      }
      if (!fbInvoices.has(inv.source_id)) hasLocalRecords = true;
    }
  }
  for (const [id, raw] of fbInvoices) {
    const code = codeOf(stringOrNull(raw.currency_code) ?? money(raw.amount).code);
    if (code !== currency || !inRange(stringOrNull(raw.create_date), period.start, period.end))
      continue;
    const bb = bbInvMap.get(id);
    if (!bb) {
      invoiceMismatchCount += 1;
      continue;
    }
    const fbAmt = parseMinor(money(raw.amount).amount, decimals);
    const bbAmt = parseMinor(bb.amount, decimals);
    if (fbAmt !== bbAmt || codeOf(bb.currency_code) !== code) {
      invoiceMismatchCount += 1;
    }
  }

  const bbPayments = sqlite
    .prepare(
      "SELECT source_id, date, currency_code, amount, from_credit, visibility_state FROM payments",
    )
    .all() as Array<{
    source_id: string;
    date: string | null;
    currency_code: string | null;
    amount: string | null;
    from_credit: number | null;
    visibility_state: number | null;
  }>;
  const bbPayMap = new Map(bbPayments.map((r) => [r.source_id, r]));
  for (const p of bbPayments) {
    if (
      p.visibility_state !== 1 &&
      !p.from_credit &&
      codeOf(p.currency_code) === currency &&
      inRange(p.date, period.start, period.end)
    ) {
      directPaymentTotalMinor += parseMinor(p.amount, decimals);
      if (!fbPayments.has(p.source_id)) hasLocalRecords = true;
    }
  }
  for (const [id, raw] of fbPayments) {
    const amt = money(raw.amount);
    const code = codeOf(amt.code ?? stringOrNull(raw.currency_code));
    if (code !== currency || !inRange(stringOrNull(raw.date), period.start, period.end)) continue;
    const bb = bbPayMap.get(id);
    if (!bb) {
      paymentMismatchCount += 1;
      continue;
    }
    if (
      parseMinor(amt.amount, decimals) !== parseMinor(bb.amount, decimals) ||
      codeOf(bb.currency_code) !== code
    ) {
      paymentMismatchCount += 1;
    }
  }

  const bbExpenses = sqlite
    .prepare("SELECT source_id, date, currency_code, amount, visibility_state FROM expenses")
    .all() as Array<{
    source_id: string;
    date: string | null;
    currency_code: string | null;
    amount: string | null;
    visibility_state: number | null;
  }>;
  const bbExpMap = new Map(bbExpenses.map((r) => [r.source_id, r]));
  const expTaxesByExp = new Map<
    string,
    Array<{ tax_percent: string | null; tax_amount: string | null }>
  >();
  for (const row of sqlite
    .prepare("SELECT expense_source_id, tax_percent, tax_amount FROM expense_taxes")
    .all() as Array<{
    expense_source_id: string;
    tax_percent: string | null;
    tax_amount: string | null;
  }>) {
    const list = expTaxesByExp.get(row.expense_source_id) ?? [];
    list.push(row);
    expTaxesByExp.set(row.expense_source_id, list);
  }

  for (const [id, raw] of fbExpenses) {
    const amt = money(raw.amount);
    const code = codeOf(amt.code ?? stringOrNull(raw.currency_code));
    if (code !== currency || !inRange(stringOrNull(raw.date), period.start, period.end)) continue;
    const bb = bbExpMap.get(id);
    if (!bb) {
      expenseMismatchCount += 1;
      continue;
    }
    if (
      parseMinor(amt.amount, decimals) !== parseMinor(bb.amount, decimals) ||
      codeOf(bb.currency_code) !== code
    ) {
      expenseMismatchCount += 1;
    }
    for (const t of expTaxesByExp.get(id) ?? []) {
      if (Number(t.tax_percent ?? 0) > 0 && parseMinor(t.tax_amount, decimals) === 0) {
        missingExpenseTaxAmountCount += 1;
      }
    }
  }

  return {
    invoiceMismatchCount,
    paymentMismatchCount,
    expenseMismatchCount,
    missingExpenseTaxAmountCount,
    hasLocalRecords,
    directInvoiceTotalMinor,
    directPaymentTotalMinor,
  };
}

/** Non-recoverable tax paid on expenses and bills in a period/currency, total and per tax name. */
function nonRecoverablePurchaseTax(
  db: DatabaseClient,
  period: { start: string; end: string },
  currency: string,
  baseCurrency: string,
  expenseTaxRecoverable: boolean,
): {
  totalMinor: number;
  byTaxName: Map<string, number>;
  hasExplicitNonRecoverableSetting: boolean;
} {
  const rules = loadTaxRules(db, expenseTaxRecoverable);
  const configuredNonRec = db
    .select({ recoverable: taxes.recoverable })
    .from(taxes)
    .all()
    .some((t) => t.recoverable === false);
  const hasExplicitNonRecoverableSetting = !expenseTaxRecoverable || configuredNonRec;

  const byTaxName = new Map<string, number>();
  let totalMinor = 0;

  const expSplits = loadExpenseTaxSplit(db, rules);
  for (const e of db.select().from(expenses).all()) {
    if (e.visibilityState === 1 || e.isPersonal || !inRange(e.date, period.start, period.end))
      continue;
    if ((e.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
    const split = expSplits.get(e.sourceId);
    if (!split || split.nonRecoverableMinor === 0) continue;
    for (const t of split.taxes) {
      if (!rules.recoverable(t.name, e.date)) {
        const key = t.name.trim().toLowerCase();
        byTaxName.set(key, (byTaxName.get(key) ?? 0) + t.amountMinor);
        totalMinor += t.amountMinor;
      }
    }
  }

  for (const b of db.select().from(bills).all()) {
    if (!isPostedBill(b) || !inRange(b.issueDate, period.start, period.end)) continue;
    if ((b.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
    for (const t of billTaxes(b.rawJson, currency)) {
      if (!rules.recoverable(t.name, b.issueDate)) {
        const key = t.name.trim().toLowerCase();
        byTaxName.set(key, (byTaxName.get(key) ?? 0) + t.amountMinor);
        totalMinor += t.amountMinor;
      }
    }
  }

  return { totalMinor, byTaxName, hasExplicitNonRecoverableSetting };
}

function classifyDifference(params: {
  reportType: ComparedReportType;
  line: string;
  taxNameKey?: string;
  fbMinor: number;
  bbMinor: number;
  deltaMinor: number;
  audit: ImportAudit;
  nonRec: ReturnType<typeof nonRecoverablePurchaseTax>;
  directRecordMatchMinor?: number | null;
}): { category: DifferenceCategory; reason: string } {
  const {
    reportType,
    line,
    taxNameKey,
    fbMinor,
    deltaMinor,
    audit,
    nonRec,
    directRecordMatchMinor,
  } = params;

  // 1. Intentional difference ONLY when an explicit BosBooks setting explains the exact delta to the minor unit.
  if (nonRec.hasExplicitNonRecoverableSetting && nonRec.totalMinor > 0) {
    if (reportType === "tax-summary") {
      const expected = taxNameKey ? (nonRec.byTaxName.get(taxNameKey) ?? 0) : nonRec.totalMinor;
      if (
        expected > 0 &&
        ((line.includes("Tax Paid") && deltaMinor === -expected) ||
          (line.includes("Net Tax") && deltaMinor === expected))
      ) {
        return {
          category: "intentional_difference",
          reason:
            "Tax is marked non-recoverable in BosBooks settings, so BosBooks keeps expense/bill tax in expense cost while FreshBooks deducts it.",
        };
      }
    }
    if (
      reportType === "profit-loss" &&
      ((line === "Total Expenses" && deltaMinor === nonRec.totalMinor) ||
        (line === "Net Profit" && deltaMinor === -nonRec.totalMinor))
    ) {
      return {
        category: "intentional_difference",
        reason:
          "Non-recoverable sales tax on expenses/bills is included in BosBooks expense cost by setting, unlike FreshBooks.",
      };
    }
  }

  // 2. Import bug when imported records in BosBooks disagree with FreshBooks source_records for this period/currency.
  if (
    (reportType === "invoice-details" && audit.invoiceMismatchCount > 0) ||
    (reportType === "payments-collected" && audit.paymentMismatchCount > 0) ||
    (reportType === "tax-summary" &&
      (audit.invoiceMismatchCount > 0 ||
        audit.expenseMismatchCount > 0 ||
        audit.missingExpenseTaxAmountCount > 0)) ||
    ((reportType === "profit-loss" || reportType === "trial-balance") &&
      (audit.invoiceMismatchCount > 0 ||
        audit.paymentMismatchCount > 0 ||
        audit.expenseMismatchCount > 0))
  ) {
    const reasons: string[] = [];
    if (audit.invoiceMismatchCount > 0)
      reasons.push(
        `${audit.invoiceMismatchCount} imported invoice(s) differ from FreshBooks source_records`,
      );
    if (audit.paymentMismatchCount > 0)
      reasons.push(
        `${audit.paymentMismatchCount} imported payment(s) differ from FreshBooks source_records`,
      );
    if (audit.expenseMismatchCount > 0)
      reasons.push(
        `${audit.expenseMismatchCount} imported expense(s) differ from FreshBooks source_records`,
      );
    if (audit.missingExpenseTaxAmountCount > 0)
      reasons.push(
        `${audit.missingExpenseTaxAmountCount} imported expense tax row(s) have a tax rate but no stored tax amount`,
      );
    return {
      category: "import_bug",
      reason: reasons.join("; "),
    };
  }

  // 3. BosBooks bug ONLY when normalized records match FreshBooks source_records and sum directly to FreshBooks' figure,
  // yet BosBooks' report output disagrees.
  if (
    directRecordMatchMinor !== undefined &&
    directRecordMatchMinor !== null &&
    !audit.hasLocalRecords &&
    directRecordMatchMinor === fbMinor
  ) {
    return {
      category: "bosbooks_bug",
      reason:
        "Imported records in BosBooks match FreshBooks' total directly, but BosBooks' report produced a different figure.",
    };
  }

  // 4. Default: never call a difference harmless on its own.
  return {
    category: "not_explained_yet",
    reason: "Not explained yet.",
  };
}

function makeDiff(params: {
  reportType: ComparedReportType;
  runSourceId: string;
  period: { start: string; end: string };
  currency: string;
  basis: "accrual" | "cash";
  line: string;
  shareableLine: string;
  fbMinor: number;
  bbMinor: number;
  decimals: number;
  audit: ImportAudit;
  nonRec: ReturnType<typeof nonRecoverablePurchaseTax>;
  taxNameKey?: string;
  directRecordMatchMinor?: number | null;
}): ReportDifference | null {
  const deltaMinor = params.bbMinor - params.fbMinor;
  if (deltaMinor === 0) return null;
  const { category, reason } = classifyDifference({
    reportType: params.reportType,
    line: params.line,
    taxNameKey: params.taxNameKey,
    fbMinor: params.fbMinor,
    bbMinor: params.bbMinor,
    deltaMinor,
    audit: params.audit,
    nonRec: params.nonRec,
    directRecordMatchMinor: params.directRecordMatchMinor,
  });
  return {
    reportType: params.reportType,
    runSourceId: params.runSourceId,
    period: params.period,
    currency: params.currency,
    basis: params.basis,
    line: params.line,
    shareableLine: params.shareableLine,
    freshBooksAmount: formatMinor(params.fbMinor, params.decimals),
    bosBooksAmount: formatMinor(params.bbMinor, params.decimals),
    delta: signedDelta(deltaMinor, params.decimals),
    deltaMinor,
    category,
    reason,
  };
}

/** Compares every stored FreshBooks report run line-by-line against BosBooks' own reports. Read-only. */
export function compareFreshBooksReports(
  db: DatabaseClient,
  sqlite: Database.Database,
  options: CompareOptions = {},
): ComparisonResult {
  const runReportImpl = options.runReportFn ?? runReport;
  const business = loadReportBusinessInfo(db);
  const baseCurrency = business.baseCurrency.toUpperCase();
  const redactor = new Redactor();

  const storedRuns = sqlite
    .prepare(
      "SELECT source_id, report_type, filters_json, raw_json FROM report_runs ORDER BY source_id",
    )
    .all() as Array<{
    source_id: string;
    report_type: string;
    filters_json: string;
    raw_json: string;
  }>;

  const allowedTypes = options.reportTypes ? new Set(options.reportTypes) : null;
  const reports: ComparedReportRun[] = [];
  const allDifferences: ReportDifference[] = [];

  for (const { fbType, bbType } of REPORT_ORDER) {
    if (allowedTypes && !allowedTypes.has(bbType)) continue;
    const runs = storedRuns.filter((r) => r.report_type === fbType);
    for (const run of runs) {
      const filters = parseJson(run.filters_json);
      const raw = parseJson(run.raw_json);
      const resp = unwrapReport(raw);
      if (Object.keys(resp).length === 0) continue;

      const start =
        stringOrNull(resp.start_date ?? filters.start_date) ??
        `${new Date().getUTCFullYear()}-01-01`;
      const end = stringOrNull(resp.end_date ?? filters.end_date) ?? `${start.slice(0, 4)}-12-31`;
      const currencyCodes = Array.isArray(resp.currency_codes)
        ? resp.currency_codes.filter((c): c is string => typeof c === "string" && c.length > 0)
        : [];
      const currency = (
        stringOrNull(resp.currency_code ?? filters.currency_code ?? currencyCodes[0]) ??
        baseCurrency
      ).toUpperCase();
      const cashBased =
        typeof resp.cash_based === "boolean"
          ? resp.cash_based
          : typeof filters.cash_based === "boolean"
            ? filters.cash_based
            : false;
      const basis: "accrual" | "cash" =
        bbType === "payments-collected" ? "cash" : cashBased ? "cash" : "accrual";
      const period = { start: start.slice(0, 10), end: end.slice(0, 10) };
      const decimals = moneyDecimals(currency);

      const audit = auditPeriodRecords(sqlite, period, currency, baseCurrency);
      const nonRec = nonRecoverablePurchaseTax(
        db,
        period,
        currency,
        baseCurrency,
        business.expenseTaxRecoverable,
      );

      let linesCompared = 0;
      const diffs: ReportDifference[] = [];
      const check = (
        line: string,
        shareableLine: string,
        fbMinor: number,
        bbMinor: number,
        extra: { taxNameKey?: string; directRecordMatchMinor?: number | null } = {},
      ) => {
        linesCompared += 1;
        const diff = makeDiff({
          reportType: bbType,
          runSourceId: run.source_id,
          period,
          currency,
          basis,
          line,
          shareableLine,
          fbMinor,
          bbMinor,
          decimals,
          audit,
          nonRec,
          ...extra,
        });
        if (diff) diffs.push(diff);
      };

      if (bbType === "tax-summary") {
        const bb = runReportImpl(db, "tax-summary", {
          start: period.start,
          end: period.end,
          currency,
          method: basis,
        });
        if (resp.total_invoiced !== undefined) {
          const fbTotal = moneyToMinor(resp.total_invoiced, decimals);
          const bbCard = bb.summaryCards?.find(
            (c) => c.label === "Total Invoiced" || c.label === "Total Collected",
          );
          const bbTotal = moneyToMinor(bbCard?.value ?? 0, decimals);
          check("Total Invoiced", "Total Invoiced", fbTotal, bbTotal);
        }
        const fbTaxes = new Map<string, { displayName: string; row: JsonRecord }>();
        for (const item of Array.isArray(resp.taxes) ? resp.taxes : []) {
          if (!isRecord(item)) continue;
          const name = stringOrNull(item.tax_name) ?? "Tax";
          fbTaxes.set(normLabel(name), { displayName: name, row: item });
        }
        const bbTaxes = new Map<string, { displayName: string; cells: Array<string | number> }>();
        for (const row of bb.rows) {
          if (row.kind !== "line") continue;
          const key = normLabel(row.label);
          bbTaxes.set(key, { displayName: row.label, cells: row.cells });
        }
        const keys = [...new Set([...fbTaxes.keys(), ...bbTaxes.keys()])].sort();
        for (const key of keys) {
          const fbEntry = fbTaxes.get(key);
          const bbEntry = bbTaxes.get(key);
          const display = fbEntry?.displayName ?? bbEntry?.displayName ?? key;
          const anon = redactor.alias("tax", key);
          const fbRow = fbEntry?.row ?? {};
          const bbCells = bbEntry?.cells ?? [];
          check(
            `${display} / Taxable Collected (Sales)`,
            `${anon} / Taxable Collected (Sales)`,
            moneyToMinor(fbRow.taxable_amount_collected, decimals),
            moneyToMinor(bbCells[1] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Tax Collected (Sales)`,
            `${anon} / Tax Collected (Sales)`,
            moneyToMinor(fbRow.tax_collected, decimals),
            moneyToMinor(bbCells[2] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Taxable Paid (Expenses)`,
            `${anon} / Taxable Paid (Expenses)`,
            moneyToMinor(fbRow.taxable_amount_paid, decimals),
            moneyToMinor(bbCells[3] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Tax Paid (Expenses)`,
            `${anon} / Tax Paid (Expenses)`,
            moneyToMinor(fbRow.tax_paid, decimals),
            moneyToMinor(bbCells[4] ?? 0, decimals),
            { taxNameKey: key },
          );
          check(
            `${display} / Net Tax`,
            `${anon} / Net Tax`,
            moneyToMinor(fbRow.net_tax, decimals),
            moneyToMinor(bbCells[5] ?? 0, decimals),
            { taxNameKey: key },
          );
        }
      } else if (bbType === "profit-loss") {
        const bb = runReportImpl(db, "profit-loss", {
          start: period.start,
          end: period.end,
          currency,
          method: basis,
        });
        const bbLastCell = (label: string) => {
          const row = bb.rows.find((r) => normLabel(r.label) === normLabel(label));
          return row ? moneyToMinor(row.cells.at(-1) ?? 0, decimals) : 0;
        };
        if (resp.total_income !== undefined) {
          const desc = isRecord(resp.total_income)
            ? (stringOrNull(resp.total_income.description) ?? "Gross Profit")
            : "Gross Profit";
          const bbTarget = normLabel(desc) === "gross profit" ? "Gross Profit" : "Total Income";
          check(
            bbTarget,
            bbTarget,
            moneyToMinor(resp.total_income, decimals),
            bbLastCell(bbTarget),
          );
        }
        if (resp.total_expenses !== undefined) {
          check(
            "Total Expenses",
            "Total Expenses",
            moneyToMinor(resp.total_expenses, decimals),
            bbLastCell("Total Expenses"),
          );
        }
        if (resp.net_profit !== undefined) {
          const bbCard = bb.summaryCards?.find((c) => normLabel(c.label) === "net profit");
          const bbTotalRow = bb.rows.find((r) => r.kind === "total");
          const bbNet = bbCard
            ? moneyToMinor(bbCard.value, decimals)
            : bbTotalRow
              ? moneyToMinor(bbTotalRow.cells.at(-1) ?? 0, decimals)
              : bbLastCell("Net Profit");
          check("Net Profit", "Net Profit", moneyToMinor(resp.net_profit, decimals), bbNet);
        }
        // Top-level income lines (e.g. Sales, Cost of Goods Sold)
        for (const item of Array.isArray(resp.income) ? resp.income : []) {
          if (!isRecord(item)) continue;
          const desc = stringOrNull(item.description) ?? "Income";
          const anon =
            normLabel(desc) === "sales" || normLabel(desc) === "cost of goods sold"
              ? desc
              : redactor.alias("income", desc);
          check(
            `Income / ${desc}`,
            `Income / ${anon}`,
            moneyToMinor(item.total, decimals),
            bbLastCell(desc),
          );
        }
        // Top-level expense categories (union of FreshBooks and BosBooks)
        const fbExp = new Map<string, { label: string; minor: number }>();
        for (const item of Array.isArray(resp.expenses) ? resp.expenses : []) {
          if (!isRecord(item)) continue;
          const desc = stringOrNull(item.description) ?? "Uncategorized";
          const key = normLabel(desc);
          fbExp.set(key, {
            label: desc,
            minor: (fbExp.get(key)?.minor ?? 0) + moneyToMinor(item.total, decimals),
          });
        }
        const bbExp = new Map<string, { label: string; minor: number }>();
        for (const row of bb.rows) {
          if (row.kind !== "line" || row.parentKey !== "expenses") continue;
          const amt = moneyToMinor(row.cells.at(-1) ?? 0, decimals);
          if (amt === 0 && normLabel(row.label) === "expenses") continue;
          const key = normLabel(row.label);
          bbExp.set(key, {
            label: row.label,
            minor: (bbExp.get(key)?.minor ?? 0) + amt,
          });
        }
        for (const key of [...new Set([...fbExp.keys(), ...bbExp.keys()])].sort()) {
          const label = fbExp.get(key)?.label ?? bbExp.get(key)?.label ?? key;
          const anon = redactor.alias("category", key);
          check(
            `Expense / ${label}`,
            `Expense / ${anon}`,
            fbExp.get(key)?.minor ?? 0,
            bbExp.get(key)?.minor ?? 0,
          );
        }
      } else if (bbType === "trial-balance") {
        const bb = runReportImpl(db, "trial-balance", {
          asOf: period.end,
          currency,
          method: basis,
        });
        const fbAccountsRaw =
          (Array.isArray(resp.accounts) && resp.accounts) ||
          (Array.isArray(resp.trial_balance) && resp.trial_balance) ||
          (Array.isArray(resp.rows) && resp.rows) ||
          [];
        const fbHasSubAccounts = fbAccountsRaw.some(
          (item) =>
            isRecord(item) &&
            (Boolean(stringOrNull(item.sub_account_name)) ||
              String(item.account_name ?? item.name ?? "").includes("—")),
        );
        const fbAccts = new Map<string, { label: string; debit: number; credit: number }>();
        for (const item of fbAccountsRaw) {
          if (!isRecord(item)) continue;
          const acctName = stringOrNull(item.account_name ?? item.name) ?? "Account";
          const subName = stringOrNull(item.sub_account_name);
          const name =
            fbHasSubAccounts && subName && normLabel(subName) !== normLabel(acctName)
              ? `${acctName} — ${subName}`
              : acctName;
          const key = normLabel(name);
          const prev = fbAccts.get(key) ?? { label: name, debit: 0, credit: 0 };
          prev.debit += moneyToMinor(item.debit, decimals);
          prev.credit += moneyToMinor(item.credit, decimals);
          fbAccts.set(key, prev);
        }
        const bbAccts = new Map<string, { label: string; debit: number; credit: number }>();
        for (const row of bb.rows) {
          if (row.kind !== "line" || row.cells[0] === "—") continue;
          // Roll BosBooks' "Account (Num) — Sub" rows up to the parent account when FreshBooks
          // reports parent accounts only; keep full sub-account granularity when FreshBooks has them.
          const rawLabel = fbHasSubAccounts
            ? row.label
            : (row.label.split(/\s+—\s+/)[0] ?? row.label);
          const key = normLabel(rawLabel);
          const prev = bbAccts.get(key) ?? { label: rawLabel, debit: 0, credit: 0 };
          prev.debit += moneyToMinor(row.cells[1] ?? 0, decimals);
          prev.credit += moneyToMinor(row.cells[2] ?? 0, decimals);
          bbAccts.set(key, prev);
        }
        for (const key of [...new Set([...fbAccts.keys(), ...bbAccts.keys()])].sort()) {
          const label = fbAccts.get(key)?.label ?? bbAccts.get(key)?.label ?? key;
          const anon = redactor.alias("account", key);
          check(
            `${label} / Debit`,
            `${anon} / Debit`,
            fbAccts.get(key)?.debit ?? 0,
            bbAccts.get(key)?.debit ?? 0,
          );
          check(
            `${label} / Credit`,
            `${anon} / Credit`,
            fbAccts.get(key)?.credit ?? 0,
            bbAccts.get(key)?.credit ?? 0,
          );
        }
        if (resp.total_debit !== undefined) {
          const bbCard = bb.summaryCards?.find((c) => c.label === "Total Debits");
          check(
            "Total Debits",
            "Total Debits",
            moneyToMinor(resp.total_debit, decimals),
            moneyToMinor(bbCard?.value ?? 0, decimals),
          );
        }
        if (resp.total_credit !== undefined) {
          const bbCard = bb.summaryCards?.find((c) => c.label === "Total Credits");
          check(
            "Total Credits",
            "Total Credits",
            moneyToMinor(resp.total_credit, decimals),
            moneyToMinor(bbCard?.value ?? 0, decimals),
          );
        }
      } else if (bbType === "payments-collected") {
        const bb = runReportImpl(db, "payments-collected", {
          start: period.start,
          end: period.end,
          currency,
        });
        const fbTotals = Array.isArray(resp.totals) ? resp.totals.filter(isRecord) : [];
        const fbTotalForCurrency = fbTotals.find(
          (t) => stringOrNull(t.code)?.toUpperCase() === currency,
        );
        const bbTotalRow = bb.rows.find((r) => r.kind === "total");
        const bbTotalMinor = moneyToMinor(bbTotalRow?.cells.at(-1) ?? 0, decimals);
        if (fbTotalForCurrency) {
          check(
            "Total Collected",
            "Total Collected",
            moneyToMinor(fbTotalForCurrency, decimals),
            bbTotalMinor,
            { directRecordMatchMinor: audit.directPaymentTotalMinor },
          );
        }
        // Group individual non-credit payments by (date, client, invoice_number, method)
        const fbLines = new Map<string, { label: string; minor: number }>();
        for (const item of Array.isArray(resp.payments) ? resp.payments : []) {
          if (!isRecord(item) || item.from_credit) continue;
          const amt = money(item.amount);
          const code = (amt.code ?? currency).toUpperCase();
          if (code !== currency) continue;
          const date = (stringOrNull(item.date) ?? "").slice(0, 10);
          const client = stringOrNull(item.client) ?? "";
          const invNum = stringOrNull(item.invoice_number) ?? "";
          const method = stringOrNull(item.method) ?? "Payment";
          const key = `${date}|${normLabel(client)}|${invNum.toLowerCase()}|${method.toLowerCase()}`;
          const label = `${date} ${client}${invNum ? ` #${invNum}` : ""} (${method})`.trim();
          fbLines.set(key, {
            label,
            minor: (fbLines.get(key)?.minor ?? 0) + parseMinor(amt.amount, decimals),
          });
        }
        const bbLines = new Map<string, { label: string; minor: number }>();
        for (const row of bb.rows) {
          if (row.kind !== "line" || row.label.endsWith("*")) continue;
          const date = row.label.slice(0, 10);
          const client = String(row.cells[0] ?? "");
          const rawInv = String(row.cells[2] ?? "");
          const invNum = rawInv === "—" ? "" : rawInv.replace(/^#/, "");
          const method = String(row.cells[3] ?? "Payment");
          const key = `${date}|${normLabel(client)}|${invNum.toLowerCase()}|${method.toLowerCase()}`;
          const label = `${date} ${client}${invNum ? ` #${invNum}` : ""} (${method})`.trim();
          bbLines.set(key, {
            label,
            minor: (bbLines.get(key)?.minor ?? 0) + moneyToMinor(row.cells.at(-1) ?? 0, decimals),
          });
        }
        for (const key of [...new Set([...fbLines.keys(), ...bbLines.keys()])].sort()) {
          const label = fbLines.get(key)?.label ?? bbLines.get(key)?.label ?? key;
          const anon = redactor.alias("payment", key);
          check(
            `Payment / ${label}`,
            anon,
            fbLines.get(key)?.minor ?? 0,
            bbLines.get(key)?.minor ?? 0,
          );
        }
      } else if (bbType === "invoice-details") {
        const bb = runReportImpl(db, "invoice-details", {
          start: period.start,
          end: period.end,
          currency,
        });
        const cardMinor = (label: string) => {
          const c = bb.summaryCards?.find((x) => x.label === label);
          return moneyToMinor(c?.value ?? 0, decimals);
        };
        if (resp.total_invoiced !== undefined) {
          check(
            "Total Invoiced",
            "Total Invoiced",
            moneyToMinor(resp.total_invoiced, decimals),
            cardMinor("Total Invoiced"),
            { directRecordMatchMinor: audit.directInvoiceTotalMinor },
          );
        }
        if (resp.total_paid !== undefined) {
          check(
            "Total Paid",
            "Total Paid",
            moneyToMinor(resp.total_paid, decimals),
            cardMinor("Total Paid"),
          );
        }
        if (resp.total_outstanding !== undefined) {
          check(
            "Total Outstanding",
            "Total Outstanding",
            moneyToMinor(resp.total_outstanding, decimals),
            cardMinor("Total Outstanding"),
          );
        }
        const fbClients = new Map<
          string,
          { label: string; invoiced: number; paid: number; outstanding: number }
        >();
        for (const item of Array.isArray(resp.clients) ? resp.clients : []) {
          if (!isRecord(item)) continue;
          const name = stringOrNull(item.organization ?? item.fname) ?? "Client";
          const key = normLabel(name);
          const prev = fbClients.get(key) ?? { label: name, invoiced: 0, paid: 0, outstanding: 0 };
          prev.invoiced += moneyToMinor(item.total_invoiced ?? item.amount, decimals);
          prev.paid += moneyToMinor(item.total_paid ?? item.paid, decimals);
          prev.outstanding += moneyToMinor(item.total_outstanding ?? item.outstanding, decimals);
          fbClients.set(key, prev);
        }
        const bbClients = new Map<
          string,
          { label: string; invoiced: number; paid: number; outstanding: number }
        >();
        for (const row of bb.rows) {
          if (row.kind !== "subtotal" || !row.label.startsWith("Total ")) continue;
          const name = row.label.slice("Total ".length).trim();
          const key = normLabel(name);
          bbClients.set(key, {
            label: name,
            invoiced: moneyToMinor(row.cells[4] ?? 0, decimals),
            paid: moneyToMinor(row.cells[5] ?? 0, decimals),
            outstanding: moneyToMinor(row.cells[6] ?? 0, decimals),
          });
        }
        for (const key of [...new Set([...fbClients.keys(), ...bbClients.keys()])].sort()) {
          const label = fbClients.get(key)?.label ?? bbClients.get(key)?.label ?? key;
          const anon = redactor.alias("client", key);
          check(
            `${label} / Total Invoiced`,
            `${anon} / Total Invoiced`,
            fbClients.get(key)?.invoiced ?? 0,
            bbClients.get(key)?.invoiced ?? 0,
          );
          check(
            `${label} / Total Paid`,
            `${anon} / Total Paid`,
            fbClients.get(key)?.paid ?? 0,
            bbClients.get(key)?.paid ?? 0,
          );
          check(
            `${label} / Total Outstanding`,
            `${anon} / Total Outstanding`,
            fbClients.get(key)?.outstanding ?? 0,
            bbClients.get(key)?.outstanding ?? 0,
          );
        }
      }

      reports.push({
        reportType: bbType,
        freshBooksEndpointId: fbType,
        runSourceId: run.source_id,
        period,
        currency,
        basis,
        linesCompared,
        differences: diffs,
      });
      allDifferences.push(...diffs);
    }
  }

  return { reports, differences: allDifferences };
}

/**
 * Formats a comparison for sharing: report, redacted line, kind of difference and delta only.
 * Contains no client/vendor/business names, no invoice numbers, and no real amounts.
 */
export function formatShareableComparison(result: ComparisonResult): string {
  if (result.reports.length === 0) {
    return "No FreshBooks report runs found in report_runs to compare.";
  }
  if (result.differences.length === 0) {
    const summary = result.reports
      .map(
        (r) =>
          `${r.reportType} (${r.period.start}..${r.period.end}, ${r.currency}, ${r.basis}): 0 differences (${r.linesCompared} lines compared)`,
      )
      .join("\n");
    return `No differences found.\n${summary}`;
  }
  const lines = [
    `Found ${result.differences.length} difference(s) across ${result.reports.length} report run(s) (redacted for sharing: no names, invoice numbers, or real amounts):`,
  ];
  for (const d of result.differences) {
    lines.push(
      `- [${d.reportType}] (${d.period.start}..${d.period.end}, ${d.currency}, ${d.basis}) | line: ${d.shareableLine} | kind: ${d.category} | diff: ${d.delta} ${d.currency}`,
    );
  }
  return lines.join("\n");
}

/** Formats the full local comparison showing both FreshBooks and BosBooks amounts. */
export function formatDetailedComparison(result: ComparisonResult): string {
  if (result.reports.length === 0) {
    return "No FreshBooks report runs found in report_runs to compare.";
  }
  if (result.differences.length === 0) {
    const summary = result.reports
      .map(
        (r) =>
          `${r.reportType} (${r.period.start}..${r.period.end}, ${r.currency}, ${r.basis}): 0 differences (${r.linesCompared} lines compared)`,
      )
      .join("\n");
    return `All compared reports match FreshBooks.\n${summary}`;
  }
  const lines = [
    `Found ${result.differences.length} difference(s) across ${result.reports.length} report run(s):`,
  ];
  for (const d of result.differences) {
    lines.push(
      `- [${d.reportType}] (${d.period.start}..${d.period.end}, ${d.currency}, ${d.basis}) ${d.line}: FreshBooks ${d.freshBooksAmount} ${d.currency} vs BosBooks ${d.bosBooksAmount} ${d.currency} (diff ${d.delta} ${d.currency}) [${d.category}] — ${d.reason}`,
    );
  }
  return lines.join("\n");
}
