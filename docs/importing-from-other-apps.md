# Importing from other apps

BosBooks reads CSV files from any app that exports them, such as Zoho Invoice,
QuickBooks, Xero, Wave, Harvest or Invoice Ninja: clients, invoices, payments,
expenses, other income, items and bank statements. Coming from FreshBooks? Use
[its own import](importing-from-freshbooks.md) instead: it brings over more.

## How every import works

1. Choose the file. The first row must be the column names.
2. Check which column holds what. BosBooks finds them by their names, and you
   can change each one. Columns it doesn't use are listed as not imported.
3. Answer what the file doesn't say:
   - **Currency**: a column with codes such as `USD`, or one currency for every
     row. Payments are in their invoice's currency, and a bank statement in its
     account's, unless the file names another.
   - **How amounts are written**: `123,456.00`, `123 456.00`, `123.456,00`,
     `123 456,00` or `123'456.00`. `1.250` can be 1,250 or 1.25.
   - **How dates are written**: year first, day first or month first.
     `05/06/2026` can be in May or June.
   - **Date**, when no column has one.

   How amounts and dates are written is chosen already when the file can be read
   only one way: `1,250.50`, or `25/06/2026`. You can still change it.

4. Check the rows, and import. A row that can't be read says why.

If the file separates its columns with commas, an amount with a comma needs
quotes around it: `"1,250.00"`. BosBooks refuses a row where that is missing.

What is in BosBooks already is recognized, so the same file can be imported
again: invoices by their number, or else by their client, date and total,
clients by email or name, items by name, payments and other income by their date
and amount, bank transactions by the bank's id or their date, amount and payee.
Expenses that look like one you have are shown, and you choose.

If the app only exports Excel files, open the file in a spreadsheet and save it
as CSV.

## Moving your invoices

1. **Clients** (optional): Clients → More Actions → Import Clients. An
   invoice's client that isn't in BosBooks yet is also added with the invoice,
   with only a name, email and currency. Import clients first to keep their
   addresses and phone numbers.
2. **Invoices**: Invoices → More Actions → Import Invoices.
3. **Payments**: Payments → More Actions → Import Payments (CSV). It finds each
   invoice by its number, so the invoices have to be there first.

## What to export

Export your invoices **with their line items**, as CSV. These columns are read:

| Column                  | Needed             | Notes                                                                                               |
| ----------------------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| Client, or client email | Yes                | Matched by company, contact name or email, archived clients too                                     |
| Amount, or rate         | Yes                | The line's amount before tax                                                                        |
| Invoice number          | For history        | Rows with the same number become one invoice. A row without a number becomes a new draft of its own |
| Issue date              | Yes                | `2026-01-31`, `31/01/2026` or `01/31/2026`. You choose when it can be read two ways                 |
| Due date                | No                 | Without one, the client's payment terms apply                                                       |
| Item, description       | No                 |                                                                                                     |
| Quantity                | No                 | 1 when it's missing                                                                                 |
| Tax name, tax percent   | No                 | One tax per line, as a percent                                                                      |
| Tax amount              | No, but include it | Compared with what BosBooks works out from the percent                                              |
| Invoice total           | No, but include it | Compared with what BosBooks works out                                                               |
| Currency                | Yes                | A code such as `USD`. Without one, choose the currency in the window                                |
| Notes                   | No                 |                                                                                                     |

Harvest's line item export has no issue date: add a column for it, filled from
Harvest's invoice export.

## Before you import

The window lists every invoice, with what needs attention first:

- **Ready**: imported as shown.
- **Already in BosBooks**: the number, client, date and total are those of an
  invoice you have, maybe an archived or deleted one. It's skipped, so importing
  the same file again only adds what's missing.
- **To check**: the total or the tax isn't the file's, an invoice you have under
  another number (or none) has the same client, date and total, or the file has
  something the import doesn't bring over, such as a discount. These are left
  out unless you tick the box to import them anyway.
- **Can't be imported**: with the reason, such as a void invoice, a missing issue
  date, a number that another invoice has, or a date in a period your books are
  locked for.

Numbered invoices come in as **Sent**, or as drafts if you choose that. Nobody is
emailed: imported invoices send no payment reminders and gain no late fees, and
your clients' own reminder and late fee settings stay as they are. If you set up
[webhooks](webhooks.md), they do receive an event for each new invoice.

Numbers are kept as they are in the file, gaps included. New invoices continue from
the last one imported. To use another number, type it on your next invoice.

You can stop a long import. What was imported stays, and importing the same file
again adds the rest.

## What doesn't come over

- Payments: import them as above. Until then a sent invoice shows as unpaid
- Discounts, deposits, shipping charges and credit notes
- A second tax on a line, or a tax given only as an amount
- Attachments, time entries and recurring invoices

## Bank statements

Banking → Import Statement reads CSV, OFX, QFX and QBO files. An OFX file says
how its amounts and dates are written. For a CSV the window also asks whether a
positive amount is money in or money out, unless the file has a column for each
or a debit or credit column that says it. Rows without an amount, totals and
balances are left out, and listed.

In OFX a negative amount is normally money out, but some card issuers write
charges as positive and payments as negative. BosBooks tells them apart by each
row's type and description (a DEBIT or fee that is positive, a payment that is
negative), asks "A positive amount is" when the rows don't settle it, and warns
in the preview when a row's type or description disagrees with its direction.
The way an account's OFX files are read is remembered, so a later file with a
single payment in it is read the same way. Change it in the window to reverse
the signs of a file.

Scripts and other apps can send the same answers to
`POST /api/banking/import-statement` as `amountFormat`, `dateFormat`,
`amountSign` and `columns` (`amountSign` is `positive-in` or `positive-out`
for an OFX file too). What they leave out is taken from the file when it
can only be read one way; a file that can be read two ways is refused, and
nothing is stored.
