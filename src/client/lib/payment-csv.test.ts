import { expect, it } from "vite-plus/test";
import { readImport } from "../../shared/csv-import-test-utils";
import type { InvoiceRow } from "./api";
import { invoiceFinder, PAYMENT_CSV_FIELDS, planPaymentImport } from "./payment-csv";

const invoices = invoiceFinder([
  { sourceId: "i1", invoiceNumber: "INV-1", clientSourceId: "c1", currencyCode: "EUR" },
] as InvoiceRow[]);
const plan = (csv: string) =>
  planPaymentImport(
    readImport(
      csv,
      PAYMENT_CSV_FIELDS,
      { currency: "" },
      {
        currencyOf: ({ invoice }) => invoices(invoice)?.currencyCode ?? undefined,
      },
    ).rows,
    invoices,
  );

it("pays the invoice with that number, in its currency", () => {
  const [payment] = plan("Invoice #,Payment Date,Amount,Method\ninv-1,2026-01-05,€25,Check");
  expect(payment).toMatchObject({
    problem: undefined,
    body: {
      invoiceSourceId: "i1",
      clientSourceId: "c1",
      amount: "25.00",
      currencyCode: "EUR",
      type: "Check",
    },
  });
});

it("says everything that is wrong with a row", () => {
  expect(
    plan(
      "invoice,date,amount,currency,method\nINV-1,2026-01-05,25,USD,Check\nINV-1,2026-01-05,$25,,Check\nINV-9,2026-01-05,25,EUR,Check\nINV-1,,0,EUR,Credit",
    ).map((p) => p.problem),
  ).toEqual([
    "Invoice INV-1 is in EUR, not USD",
    'Invalid amount "$25"',
    'No invoice numbered "INV-9"',
    expect.stringMatching(/^Missing date; "Credit" is credit applied.*; The amount must be more/),
  ]);
});

it("tells two numbers apart that differ only in case", () => {
  const find = invoiceFinder([
    { sourceId: "upper", invoiceNumber: "AB-7" },
    { sourceId: "lower", invoiceNumber: "ab-7" },
    { sourceId: "only", invoiceNumber: "Cd-8" },
  ] as InvoiceRow[]);
  expect(["AB-7", "ab-7", "Ab-7", "CD-8"].map((n) => find(n)?.sourceId)).toEqual([
    "upper",
    "lower",
    undefined,
    "only",
  ]);
  // The number itself is an archived or a deleted invoice's: another client's ab-7 isn't meant.
  for (const visibilityState of [1, 2])
    expect(
      invoiceFinder([
        { sourceId: "gone", invoiceNumber: "AB-7", visibilityState },
        { sourceId: "lower", invoiceNumber: "ab-7", visibilityState: 0 },
      ] as InvoiceRow[])("AB-7"),
    ).toBeUndefined();
});
