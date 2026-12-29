/**
 * After a FreshBooks re-import marks records deleted in FreshBooks as deleted here (#389), or adds a
 * payment to a record it keeps, the balances that depend on them are worked out again: an invoice's
 * paid and outstanding amounts once a payment comes or goes, a credit's remaining amount, a bill's
 * paid amount, and the client's totals.
 */
import type { DatabaseClient } from "../../db/client";
import { money } from "../../importers/context";
import type { JsonRecord } from "../../importers/context";
import {
  ensureBillPaidElsewhere,
  recomputeBillPaid,
  recomputeClientBalances,
  recomputeClientCreditBalances,
  recomputeCreditNoteBalance,
  recomputeInvoiceBalances,
} from "../repositories/resources";

const idOf = (v: unknown): string | null =>
  v === undefined || v === null || v === "" || v === 0 || v === "0" ? null : String(v);

export function refreshAfterFreshBooksDeletions(
  db: DatabaseClient,
  endpointId: string,
  records: JsonRecord[],
): void {
  const invoices = new Set<string>();
  const credits = new Set<string>();
  const bills = new Set<string>();
  const clients = new Set<string>();
  /** Clients whose credits are matched with their uses again, with what deleted uses give back. */
  const creditsOf = new Map<string, Map<string, number>>();
  for (const raw of records) {
    const client = idOf(raw.clientid ?? raw.customerid);
    if (client) clients.add(client);
    if (endpointId === "payments") {
      const invoice = idOf(raw.invoiceid);
      if (invoice) invoices.add(invoice);
      const credit = idOf(raw.creditid);
      if (credit) credits.add(credit);
      else if (client && raw.from_credit) {
        const back = creditsOf.get(client) ?? new Map<string, number>();
        creditsOf.set(client, back);
        const { amount, code } = money(raw.amount);
        if (!raw.added && code) back.set(code, (back.get(code) ?? 0) + Number(amount));
      }
    }
    if (endpointId === "billPayments") {
      const bill = idOf(raw.billid);
      // What FreshBooks said was paid stays paid, whether or not its payment came with the bill.
      if (bill && raw.added) ensureBillPaidElsewhere(db, bill, true);
      if (bill) bills.add(bill);
    }
  }
  for (const id of invoices) recomputeInvoiceBalances(db, id);
  for (const id of credits) recomputeCreditNoteBalance(db, id);
  for (const [id, back] of creditsOf) recomputeClientCreditBalances(db, id, back);
  for (const id of bills) recomputeBillPaid(db, id);
  for (const id of clients) recomputeClientBalances(db, id);
}
