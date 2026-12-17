import type { DatabaseClient } from "../../db/client";
import { businesses, businessSettings } from "../../db/schema";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";

/**
 * Minimal view of the active business used by reports and dashboards.
 * Everything comes from the database; when nothing is configured the values
 * are empty / neutral (never the original author's data).
 */
export type ReportBusinessInfo = {
  businessSourceId: string | null;
  /** The business's own accounting-system ID (set by an importer), or null. */
  accountingSystemId: string | null;
  companyName: string;
  ownerName: string;
  taxNumber: string;
  baseCurrency: string;
  timezone: string;
  /** Month (1-12) the fiscal year starts in. Defaults to January. */
  fiscalYearStartMonth: number;
  /** Default hourly rate from business settings (rawJson.defaultHourlyRate), or null when not configured. */
  defaultHourlyRate: number | null;
  /** Whether sales tax paid on expenses is recoverable (excluded from expense cost). Default true. */
  expenseTaxRecoverable: boolean;
};

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function parseFiscalYearStartMonth(fiscalYearEnd: string): number {
  // Accept "MM-DD", "YYYY-MM-DD", "MM" or a month name/number; the fiscal year starts the month after it ends.
  const m = fiscalYearEnd.match(/^(?:\d{4}-)?(\d{1,2})(?:-\d{1,2})?$/);
  if (m) {
    const endMonth = Number(m[1]);
    if (endMonth >= 1 && endMonth <= 12) return (endMonth % 12) + 1;
  }
  return 1;
}

function parseRate(v: unknown): number | null {
  const x =
    typeof v === "number" ? v : typeof v === "string" ? Number(v.replaceAll(",", "")) : Number.NaN;
  return Number.isFinite(x) && x > 0 ? x : null;
}

export function loadReportBusinessInfo(db: DatabaseClient): ReportBusinessInfo {
  const settings = db.select().from(businessSettings).limit(1).all()[0];
  const biz = db.select().from(businesses).limit(1).all()[0];
  const raw = ((settings?.rawJson ?? {}) as Record<string, unknown>) || {};
  const currency = (
    str(settings?.baseCurrency) ||
    str(biz?.defaultCurrencyCode) ||
    str(raw.currency) ||
    EMPTY_BUSINESS_PROFILE.currency
  ).toUpperCase();
  const timezone = str(raw.timezone) || str(biz?.timezone) || EMPTY_BUSINESS_PROFILE.timezone;
  return {
    businessSourceId: settings?.businessSourceId ?? biz?.sourceId ?? null,
    accountingSystemId: biz?.accountingSystemId ?? null,
    companyName: str(settings?.companyName) || str(biz?.name),
    ownerName: str(settings?.ownerName),
    taxNumber: str(settings?.taxNumber),
    baseCurrency: currency,
    timezone,
    fiscalYearStartMonth: parseFiscalYearStartMonth(str(settings?.fiscalYearEnd)),
    defaultHourlyRate: parseRate(raw.defaultHourlyRate ?? raw.default_hourly_rate),
    expenseTaxRecoverable:
      raw.expenseTaxRecoverable !== false && raw.expense_tax_recoverable !== false,
  };
}

/** Today's date in the business timezone (YYYY-MM-DD). */
export function businessToday(info: Pick<ReportBusinessInfo, "timezone">): string {
  return todayISO(info.timezone);
}
