/** Import Payments (Payments → More Actions): each row pays an invoice that is in BosBooks. */
import type { CsvField, CsvRow } from "../../shared/csv-import";
import { moneyAmountProblem, storedMoney } from "../../shared/money";
import type { InvoiceRow } from "./api";

type PaymentCsvField = "invoice" | "date" | "amount" | "currency" | "method" | "notes";

export const PAYMENT_CSV_FIELDS: Array<CsvField<PaymentCsvField>> = [
  {
    key: "invoice",
    label: "Invoice number",
    // invoiceNumber is the header our own export writes.
    aliases: ["invoice number", "invoice", "invoice #", "invoice no"],
    required: true,
  },
  { key: "date", label: "Date", aliases: ["date", "payment date"], type: "date", required: true },
  { key: "amount", label: "Amount", aliases: ["amount"], type: "amount", required: true },
  // Not asked for: a payment is in its invoice's currency.
  { key: "currency", label: "Currency", aliases: ["currency", "currency code"], type: "currency" },
  { key: "method", label: "Method", aliases: ["method", "type", "payment method"] },
  { key: "notes", label: "Notes", aliases: ["notes", "note"] },
];

export type InvoiceFinder = (number: string) => InvoiceRow | undefined;
/**
 * An active invoice by its number: as it is written, else in any case when only one can be meant.
 * `invoices` are the archived and deleted ones too: another client's inv-1 isn't a deleted INV-1.
 */
export function invoiceFinder(invoices: InvoiceRow[]): InvoiceFinder {
  const inAnyCase = new Map<string, InvoiceRow[]>();
  for (const i of invoices) {
    const key = (i.invoiceNumber ?? "").trim().toLowerCase();
    inAnyCase.set(key, [...(inAnyCase.get(key) ?? []), i]);
  }
  return (number) => {
    const alike = inAnyCase.get(number.toLowerCase()) ?? [];
    const written = alike.filter((i) => (i.invoiceNumber ?? "").trim() === number);
    const active = (written.length ? written : alike).filter((i) => !i.visibilityState);
    return active.length === 1 ? active[0] : undefined;
  };
}

export type PlannedPayment = {
  line: number;
  number: string;
  invoice?: InvoiceRow;
  problem?: string;
  /** For POST /api/resources/payments. */
  body: {
    invoiceSourceId: string;
    clientSourceId: string | null;
    date: string;
    type: string;
    amount: string;
    currencyCode: string;
    note: string;
  };
};

export function planPaymentImport(
  rows: Array<CsvRow<PaymentCsvField>>,
  findInvoice: InvoiceFinder,
): PlannedPayment[] {
  return rows.map(({ line, values, problems }) => {
    const { invoice: number, date, amount, currency, method, notes } = values;
    const invoice = findInvoice(number);
    const why = [...problems];
    if (number && !invoice) why.push(`No invoice numbered "${number}"`);
    if (invoice?.currencyCode && currency && currency !== invoice.currencyCode)
      why.push(`Invoice ${number} is in ${invoice.currencyCode}, not ${currency}`);
    // As our own export writes credit applied to an invoice: importing it would count it as cash.
    if (/^credit$/i.test(method))
      why.push(
        '"Credit" is credit applied to an invoice, not money received. Take the line out and apply the credit in BosBooks, or write Credit Card if it was a card payment.',
      );
    if (amount && Number(amount) <= 0) why.push("The amount must be more than zero");
    const amountProblem = amount && currency ? moneyAmountProblem(Number(amount), currency) : null;
    if (amountProblem) why.push(amountProblem);
    return {
      line,
      number,
      invoice,
      problem: why.join("; ") || undefined,
      body: {
        invoiceSourceId: invoice?.sourceId ?? "",
        clientSourceId: invoice?.clientSourceId ?? null,
        date,
        type: method || "Other",
        amount: amount && currency ? storedMoney(amount, currency) : "",
        currencyCode: currency,
        note: notes,
      },
    };
  });
}
