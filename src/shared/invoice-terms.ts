/**
 * The payment terms a new invoice starts with: due 30 days after it is issued (net 30), the same
 * whether it is made with "New invoice" or generated from Time Tracking or a project. Freshbos has
 * no business- or client-level terms setting yet; when one is added, it belongs here.
 */
import { addIsoDays, isIsoDate } from "./late-payments";

export const DEFAULT_INVOICE_DUE_DAYS = 30;

/** The default due date for an invoice issued on `issueDate` (YYYY-MM-DD). */
export function defaultInvoiceDueDate(issueDate: string): string {
  const day = issueDate.slice(0, 10);
  return isIsoDate(day) ? addIsoDays(day, DEFAULT_INVOICE_DUE_DAYS) : issueDate;
}
