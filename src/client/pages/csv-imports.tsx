/**
 * The CSV imports (#1251) of invoices, clients, items, expenses, payments and other income, each one
 * CsvImportWindow. Bank statements have theirs in banking.tsx.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { alreadyInBooks, csvColumn } from "../../shared/csv-import";
import type { RecordKey } from "../../shared/csv-import";
import { toMinor } from "../../shared/business";
import { CLIENT_REQUEST_ID_KEY } from "../../shared/record-version";
import { canonicalUncategorized } from "../../shared/uncategorized";
import { CsvImportWindow, plural, useCsvImport } from "../components/csv-import";
import type { ImportRow } from "../components/csv-import";
import { duplicateHitHeadline, duplicateReasonsText } from "../components/duplicate-expense-check";
import {
  apiGet,
  apiSend,
  clientNameMap,
  fetchInvoicesByNumbers,
  useResourceList,
  useSettingsSection,
} from "../lib/api";
import type { ClientRow, GenericRow, InvoiceRow, PaymentRow } from "../lib/api";
import { CLIENT_CSV_FIELDS, CLIENT_CSV_NEEDS, planClientImport } from "../lib/client-csv";
import type { PlannedClient } from "../lib/client-csv";
import { useClientsByIds, useClientsNamed } from "../lib/client-picker";
import { OTHER_APPS_GUIDE_URL } from "../lib/docs-links";
import { EXPENSE_CSV_FIELDS, importedExpenseBody, planExpenseImport } from "../lib/expense-csv";
import type { PlannedExpense } from "../lib/expense-csv";
import { formatDate, formatDateInWords, money, unitPrice } from "../lib/format";
import {
  guessInvoiceColumns,
  importedInvoiceBody,
  INVOICE_CSV_FIELDS,
  INVOICE_CSV_NEEDS,
  newClientBody,
  newClientKey,
  planInvoiceImport,
} from "../lib/invoice-csv";
import type { PlannedInvoice } from "../lib/invoice-csv";
import { ITEM_CSV_FIELDS, planItemImport } from "../lib/item-csv";
import type { PlannedItem } from "../lib/item-csv";
import { invoiceFinder, PAYMENT_CSV_FIELDS, planPaymentImport } from "../lib/payment-csv";
import type { PlannedPayment } from "../lib/payment-csv";
import { checkImportRows } from "./expense-import-duplicates";
import { OTHER_INCOME_CSV_FIELDS, planOtherIncomeImport } from "./other-income";
import type { PlannedOtherIncome } from "./other-income";

type Planned<T> = ImportRow & { record: T };
type WindowProps = { onClose: () => void };

const create = (resource: string, body: Record<string, unknown>, requestId: string) =>
  apiSend<{ data: { sourceId: string } }>(`/api/resources/${resource}`, "POST", {
    ...body,
    [CLIENT_REQUEST_ID_KEY]: requestId,
  });
const amountText = (amount: string, currency: string) =>
  amount && currency ? money(amount, currency) : amount;
const dateText = (iso: string) => (iso ? formatDateInWords(iso) : "");
/** Every record a list page finds, archived ones too: what is archived is still in the books. */
const listed = async <T,>(path: string, query: Record<string, string> = {}): Promise<T[]> =>
  (
    await Promise.all(
      ["active", "archived"].map((view) =>
        apiGet<{ data: { rows: T[] } }>(
          `${path}?${new URLSearchParams({ ...query, all: "1", view })}`,
        ),
      ),
    )
  ).flatMap((page) => page.data.rows);
/** What makes a record the same one as in the books. */
const sameKey = (...parts: Array<string | number>) => parts.join("|");
const IN_BOOKS = "Already in BosBooks: the same date and amount";

const guide = (
  <a href={OTHER_APPS_GUIDE_URL} target="_blank" rel="noreferrer">
    an export from another app
  </a>
);

export function ImportInvoicesWindow({ onClose }: WindowProps) {
  const csv = useCsvImport(INVOICE_CSV_FIELDS, {
    needs: INVOICE_CSV_NEEDS,
    guess: guessInvoiceColumns,
    groupBy: "number",
  });
  const { table, columns, read } = csv;
  const [status, setStatus] = useState<"sent" | "draft">("sent");

  // Only the clients and invoice numbers the file names, matched on the server (#492).
  const names = useMemo(
    () => [
      ...csvColumn(table, columns.client),
      ...csvColumn(table, columns.email).flatMap((v) => v.split(/[;,\s]+/)),
    ],
    [table, columns],
  );
  const clients = useClientsNamed(names, { includeArchived: true });
  const numbers = useMemo(
    () => [...new Set(csvColumn(table, columns.number).filter(Boolean))],
    [table, columns],
  );
  const usedNumbers = useQuery({
    // Under ["resources", "invoices"], so importing refreshes it.
    queryKey: ["resources", "invoices", "used-numbers", numbers],
    enabled: numbers.length > 0,
    staleTime: 0,
    queryFn: () => fetchInvoicesByNumbers(numbers, { anyStatus: true }),
  });
  const lockDate = useSettingsSection<{ financialLockDate?: string | null }>("accounting").data
    ?.financialLockDate;
  const clientNames = clientNameMap(clients.data);

  const plan = planInvoiceImport(read(), {
    table,
    columns,
    amountFormat: csv.answers.amountFormat,
    clients: clients.data ?? [],
    usedNumbers: new Map(usedNumbers.data?.map((i) => [(i.invoiceNumber ?? "").trim(), i])),
    lockDate,
    formatDate,
  }).sort(
    // Oldest first, then the rows without a number, which take the next free one: before the others,
    // they could take a number that the file uses further down.
    (a, b) =>
      Number(!a.number) - Number(!b.number) ||
      (a.number ? a.issueDate.localeCompare(b.issueDate) : 0) ||
      a.line - b.line,
  );
  // One without a number, or with one the books don't have (a spreadsheet makes 0000012 into 12), is
  // known by its client, date and total. The one in the books is the one that was ready, not one that
  // can't be imported or was left to check.
  const unknown = plan
    .filter((i) => !i.exists && i.client && i.issueDate && !i.problem)
    .sort((a, b) => Number(Boolean(a.differs)) - Number(Boolean(b.differs)));
  const dates = unknown.map((i) => i.issueDate).sort();
  const recorded = useQuery({
    queryKey: ["resources", "invoices", "import-duplicates", dates[0], dates.at(-1)],
    enabled: dates.length > 0,
    staleTime: 0,
    queryFn: () => listed<InvoiceRow>("/api/invoices/list", { from: dates[0], to: dates.at(-1)! }),
  });
  // One that a row is by its number isn't another row's.
  const known = new Set(plan.filter((i) => i.exists).map((i) => i.number));
  // Of two alike, it is the one whose number is the same without the zeros.
  const withoutZeros = (number: string | null) => (number ?? "").trim().replace(/^0+/, "");
  const thereAt = alreadyInBooks(
    unknown.map((i) => [
      sameKey(i.client!.sourceId, i.issueDate, Number(i.total), i.currency),
      withoutZeros(i.number),
    ]),
    (recorded.data ?? [])
      .filter((i) => !known.has((i.invoiceNumber ?? "").trim()))
      .map((i): RecordKey => [
        sameKey(
          i.clientSourceId ?? "",
          (i.createDate ?? "").slice(0, 10),
          Number(i.amount),
          i.currencyCode ?? "",
        ),
        withoutZeros(i.invoiceNumber),
      ]),
  );
  const there = new Set(unknown.filter((_, at) => thereAt[at]));
  const rows = plan.map((i): Planned<PlannedInvoice> => ({
    record: i,
    line: i.line,
    name: i.number,
    cells: [
      i.number,
      (i.client && clientNames.get(i.client.sourceId)) || i.clientName || i.email,
      dateText(i.issueDate),
      dateText(i.dueDate),
      i.lines.length,
      amountText(i.total, i.currency),
    ],
    exists: i.exists,
    problem: i.problem,
    ask:
      there.has(i) || i.differs
        ? {
            why: [there.has(i) ? IN_BOOKS : "", i.differs].filter(Boolean).join("; "),
            ticked: false,
          }
        : undefined,
  }));
  /** The clients made for this window's invoices. */
  const made = useRef(new Map<string, string>());
  const newClients = (invoices: Array<Planned<PlannedInvoice>>) => [
    ...new Map(
      invoices
        .filter(({ record: i }) => !i.client)
        .map(({ record: i }) => [newClientKey(i), i.clientName || i.email]),
    ).values(),
  ];
  const isSent = (i: Planned<PlannedInvoice>) => status === "sent" && Boolean(i.record.number);

  return (
    <CsvImportWindow
      id="invoice-import"
      title="Import Invoices from CSV"
      noun={["invoice"]}
      intro={
        <>
          Upload a <code>.csv</code> file, such as {guide}, or paste rows. The first line must be a
          header row. Rows with the same invoice number become one invoice; a row without a number
          becomes a draft. Nobody is emailed.
        </>
      }
      example={
        "invoice number,issue date,due date,client,description,quantity,rate,currency\nINV-001,2026-01-01,2026-01-31,Acme Inc.,Consulting services,8,150.00,USD"
      }
      csv={csv.source}
      heads={[
        { label: "Invoice" },
        { label: "Client" },
        { label: "Issued" },
        { label: "Due" },
        { label: "Lines", num: true },
        { label: "Total", num: true },
      ]}
      rows={rows}
      lookup={{
        isFetching: clients.isFetching || usedNumbers.isFetching || recorded.isFetching,
        // A client that wasn't found would be made twice.
        error: clients.error ?? usedNumbers.error ?? recorded.error,
      }}
      partly
      askAll={(n) => `Also import ${plural(n, "invoice")} to check`}
      choices={
        numbers.length > 0 ? (
          <div className="field">
            <label htmlFor="invoice-import-status">Import as</label>
            <select
              id="invoice-import-status"
              className="select"
              value={status}
              onChange={(e) => setStatus(e.target.value as "sent" | "draft")}
            >
              <option value="sent">Sent</option>
              <option value="draft">Draft</option>
            </select>
          </div>
        ) : null
      }
      summary={(chosen) => {
        const added = newClients(chosen);
        return (
          <>
            {chosen.some((i) => i.record.number) ? (
              <p style={{ margin: 0 }}>New invoices will continue from the imported numbers.</p>
            ) : null}
            {added.length > 0 ? (
              <p style={{ margin: 0, maxHeight: 80, overflow: "auto" }}>
                {plural(added.length, "new client")} will be added: {added.join(", ")}.
              </p>
            ) : null}
          </>
        );
      }}
      save={async ({ record: inv }, requestId) => {
        const key = newClientKey(inv);
        let clientId = inv.client?.sourceId ?? made.current.get(key);
        if (!clientId) {
          clientId = (await create("clients", newClientBody(inv), `${requestId}-client`)).data
            .sourceId;
          made.current.set(key, clientId);
        }
        await create("invoices", importedInvoiceBody(inv, clientId, status), requestId);
      }}
      refresh={["clients", "invoices"]}
      savedText={(saved) => {
        const sent = saved.filter(isSent).length;
        const drafts = saved.length - sent;
        const added = newClients(saved).length;
        return `${[
          ...(sent > 0 || drafts === 0 ? [plural(sent, "sent invoice")] : []),
          ...(drafts > 0 ? [plural(drafts, "draft")] : []),
        ].join(" and ")}${added > 0 ? ` and added ${plural(added, "client")}` : ""}`;
      }}
      after={(saved) =>
        saved.some(isSent) ? (
          <p style={{ margin: 0 }}>
            They show as unpaid. To record what was paid, go to <Link to="/payments">Payments</Link>{" "}
            → More Actions → Import Payments (CSV), which finds each invoice by its number.
          </p>
        ) : null
      }
      onClose={onClose}
    />
  );
}

export function ImportClientsWindow({ onClose }: WindowProps) {
  const csv = useCsvImport(CLIENT_CSV_FIELDS, { needs: CLIENT_CSV_NEEDS });
  const read = csv.read();
  // Clients with the file's emails or names, archived ones too, so none is added twice (#492).
  const known = useClientsNamed(
    read.flatMap(({ values: v }) => [
      v.email,
      v.organization,
      [v.firstName, v.lastName].filter(Boolean).join(" "),
    ]),
    { includeArchived: true },
  );
  const rows = planClientImport(read, known.data ?? []).map((c): Planned<PlannedClient> => ({
    record: c,
    line: c.line,
    name: c.name,
    cells: [c.name, c.body.email, c.body.p_city, c.body.currencyCode],
    exists: c.exists,
    problem: c.problem,
  }));
  return (
    <CsvImportWindow
      id="client-import"
      title="Import Clients from CSV"
      noun={["client"]}
      intro={
        <>
          Upload a <code>.csv</code> file, such as {guide} or your own from Export Clients, or paste
          rows. The first line must be a header row. A client you already have, by email or by name,
          is skipped.
        </>
      }
      example={
        "Organization,First Name,Last Name,Email,Phone,Currency\nAcme Inc.,Jane,Doe,jane@example.com,,USD"
      }
      csv={csv.source}
      heads={[{ label: "Client" }, { label: "Email" }, { label: "City" }, { label: "Currency" }]}
      rows={rows}
      lookup={known}
      save={({ record }, requestId) => create("clients", record.body, requestId)}
      refresh={["clients"]}
      onClose={onClose}
    />
  );
}

export function ImportItemsWindow({
  existingNames,
  lookup,
  onClose,
}: WindowProps & {
  existingNames: string[];
  /** How the names are doing: without them, every item would be added again. */
  lookup: { isFetching: boolean; error: unknown };
}) {
  const csv = useCsvImport(ITEM_CSV_FIELDS);
  const rows = planItemImport(csv.read(), existingNames).map((i): Planned<PlannedItem> => ({
    record: i,
    line: i.line,
    name: i.name,
    cells: [i.name, i.sku, i.stock, i.problem ? i.rate : unitPrice(i.rate, i.currency)],
    exists: i.exists,
    problem: i.problem,
  }));
  return (
    <CsvImportWindow
      id="item-import"
      title="Import Items from CSV"
      noun={["item"]}
      intro={
        <>
          Upload a <code>.csv</code> file, such as {guide} or your own from Export Items, or paste
          rows. The first line must be a header row. An item whose name you already have is skipped.
          Leave Stock empty for an item whose stock you don&apos;t track.
        </>
      }
      example={
        'Name,Description,SKU,Stock,Rate,Currency\n"Sample Service","Example description",SKU-001,10,100.00,USD'
      }
      csv={csv.source}
      heads={[
        { label: "Name" },
        { label: "SKU" },
        { label: "Stock", num: true },
        { label: "Rate", num: true },
      ]}
      rows={rows}
      lookup={lookup}
      save={({ record: i }, requestId) =>
        create(
          "items",
          {
            name: i.name,
            title: i.name,
            type: "item",
            description: i.description,
            sku: i.sku,
            ...(i.stock === null
              ? { trackInventory: false }
              : { trackInventory: true, inventory: i.stock }),
            amount: i.rate,
            unit_cost: { amount: i.rate, code: i.currency },
            currencyCode: i.currency,
            vis_state: 0,
          },
          requestId,
        )
      }
      refresh={["items"]}
      onClose={onClose}
    />
  );
}

export function ImportExpensesWindow({ onClose }: WindowProps) {
  const csv = useCsvImport(EXPENSE_CSV_FIELDS);
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  const categories = (categoriesQuery.data ?? []).map((c) => {
    const raw = (c.rawJson ?? {}) as Record<string, unknown>;
    return {
      sourceId: String(c.sourceId),
      name: String(c.title ?? raw.category ?? raw.name ?? "").trim(),
      visibilityState: (c as { visibilityState?: number | null }).visibilityState ?? 0,
    };
  });
  const uncategorized = canonicalUncategorized(categories.map((c) => ({ ...c, category: c.name })));
  const plan = planExpenseImport(csv.read(), categories, uncategorized?.sourceId ?? null);
  // The same duplicate check as every other way of adding an expense (#301, #338): against the books
  // and against the rows above in this file. A failed check never blocks the import.
  const good = plan.filter((e) => !e.problem);
  const candidates = good.map((e) => ({
    date: e.date,
    amount: Number(e.amount),
    amountMinor: toMinor(Number(e.amount), 3),
    currency: e.currency,
    vendor: e.vendor,
  }));
  const duplicates = useQuery({
    queryKey: ["resources", "expenses", "import-duplicates", candidates],
    enabled: candidates.length > 0 && !categoriesQuery.isLoading,
    staleTime: 0,
    retry: false,
    queryFn: () => checkImportRows(candidates),
  });
  const rows = plan.map((e): Planned<PlannedExpense> => {
    const check = duplicates.data?.checks[good.indexOf(e)];
    const hit = check?.book[0];
    const above = check?.inFile && (!hit || check.inFile.score > hit.score) ? check.inFile : null;
    const why = above
      ? `Same as line ${good[above.index].line} in this file: ${duplicateReasonsText(above.reasons)}`
      : hit
        ? `${duplicateHitHeadline(hit)} ${hit.kind === "draft" ? "A receipt waiting for review: " : ""}${duplicateReasonsText(hit.reasons)}`
        : "";
    return {
      record: e,
      line: e.line,
      name: e.vendor,
      cells: [e.vendor, dateText(e.date), e.category?.name, amountText(e.amount, e.currency)],
      problem: e.problem,
      ask: check?.score ? { why, ticked: !check.skipByDefault } : undefined,
    };
  });
  return (
    <CsvImportWindow
      id="expense-import"
      title="Import Expenses from CSV"
      noun={["expense"]}
      intro={
        <>
          Upload a <code>.csv</code> file, such as {guide}, or paste rows. The first line must be a
          header row. Each row is checked against your expenses and the rows above it, and likely
          duplicates are marked.
        </>
      }
      example={
        "date,vendor,category,amount,currency,notes\n2026-01-31,Acme Inc.,Office Expenses & Postage,25.00,USD,Monthly plan"
      }
      csv={csv.source}
      heads={[
        { label: "Vendor" },
        { label: "Date" },
        { label: "Category" },
        { label: "Amount", num: true },
      ]}
      rows={rows}
      lookup={{
        isFetching: categoriesQuery.isLoading || duplicates.isFetching,
        error: categoriesQuery.error,
      }}
      askAll={(n) => `Also import ${plural(n, "expense")} that look like duplicates`}
      summary={() =>
        duplicates.error ? (
          <p role="alert" style={{ color: "var(--danger-text)", margin: 0 }}>
            Couldn&apos;t check these rows for duplicates. Look them over before importing.
          </p>
        ) : duplicates.data?.sensitivity === "off" ? (
          <p className="muted" style={{ margin: 0 }}>
            Duplicate detection is off (Settings → Expenses), so rows aren&apos;t checked.
          </p>
        ) : null
      }
      save={({ record }, requestId) => create("expenses", importedExpenseBody(record), requestId)}
      refresh={["expenses"]}
      onClose={onClose}
    />
  );
}

export function ImportPaymentsWindow({ onClose }: WindowProps) {
  const csv = useCsvImport(PAYMENT_CSV_FIELDS);
  const { table, columns } = csv;
  const numbers = useMemo(
    () => [...new Set(csvColumn(table, columns.invoice).filter(Boolean))],
    [table, columns],
  );
  const invoices = useQuery({
    queryKey: ["resources", "invoices", "by-number", numbers],
    enabled: numbers.length > 0,
    staleTime: 0,
    queryFn: () => fetchInvoicesByNumbers(numbers, { anyStatus: true }),
  });
  const findInvoice = invoiceFinder(invoices.data ?? []);
  const plan = planPaymentImport(
    csv.read(({ invoice }) => findInvoice(invoice)?.currencyCode ?? ""),
    findInvoice,
  );
  const clients = useClientsByIds(plan.map((p) => p.body.clientSourceId));
  const clientNames = clientNameMap(clients.data);
  const dates = plan
    .map((p) => p.body.date)
    .filter(Boolean)
    .sort();
  const recorded = useQuery({
    queryKey: ["resources", "payments", "import-duplicates", dates[0], dates.at(-1)],
    enabled: dates.length > 0,
    staleTime: 0,
    queryFn: async () =>
      (
        await listed<PaymentRow>("/api/payments/list", {
          dateFrom: dates[0],
          dateTo: dates.at(-1)!,
        })
      )
        // Credit applied to an invoice isn't money received.
        .filter((p) => !p.fromCredit)
        .map((p): RecordKey => [
          sameKey(p.invoiceSourceId ?? "", p.date ?? "", Number(p.amount)),
          // A cheque's number tells more than Check or Cheque.
          (p.note ?? "").trim(),
          (p.type ?? "").toLowerCase(),
        ]),
  });
  const there = alreadyInBooks(
    plan.map(({ body: b }) => [
      sameKey(b.invoiceSourceId, b.date, Number(b.amount)),
      b.note,
      b.type.toLowerCase(),
    ]),
    recorded.data ?? [],
  );
  const rows = plan.map((p, i): Planned<PlannedPayment> => ({
    record: p,
    line: p.line,
    name: p.number,
    cells: [
      p.number,
      clientNames.get(p.body.clientSourceId ?? ""),
      dateText(p.body.date),
      p.body.type,
      amountText(p.body.amount, p.body.currencyCode),
    ],
    problem: p.problem,
    ask: there[i] ? { why: IN_BOOKS, ticked: false } : undefined,
  }));
  return (
    <CsvImportWindow
      id="payment-import"
      title="Import Invoice Payments (CSV)"
      noun={["payment"]}
      intro={
        <>
          Upload a <code>.csv</code> file, such as {guide} or your own from Export Invoice Payments,
          or paste rows. The first line must be a header row. Each payment is matched to an invoice
          by its number, and is in that invoice&apos;s currency.
        </>
      }
      example={"invoice,date,amount,method,notes\nINV-001,2026-01-31,1200.00,Check,"}
      csv={csv.source}
      heads={[
        { label: "Invoice" },
        { label: "Client" },
        { label: "Date" },
        { label: "Method" },
        { label: "Amount", num: true },
      ]}
      rows={rows}
      lookup={{
        isFetching: invoices.isFetching || recorded.isFetching || clients.isFetching,
        error: invoices.error ?? recorded.error ?? clients.error,
      }}
      askAll={(n) => `Also import ${plural(n, "payment")} already in BosBooks`}
      save={({ record }, requestId) => create("payments", record.body, requestId)}
      refresh={["payments"]}
      onClose={onClose}
    />
  );
}

export function ImportOtherIncomeWindow({ onClose }: WindowProps) {
  const csv = useCsvImport(OTHER_INCOME_CSV_FIELDS);
  const { table, columns } = csv;
  // Only the clients the file names, matched on the server (#492).
  const names = useMemo(() => csvColumn(table, columns.client), [table, columns]);
  const clients = useClientsNamed(names);
  const recorded = useQuery({
    queryKey: ["resources", "otherIncomes", "import-duplicates"],
    enabled: csv.ready,
    staleTime: 0,
    queryFn: async () =>
      (await listed<Record<string, unknown>>("/api/other-income/list")).map((r): RecordKey => [
        sameKey(
          String(r.sourceName ?? "").toLowerCase(),
          String(r.date ?? ""),
          Number(r.amount),
          String(r.currencyCode ?? ""),
        ),
        String(r.clientSourceId ?? ""),
        String(r.note ?? "").trim(),
        String(r.paymentType ?? "").toLowerCase(),
      ]),
  });
  const plan = planOtherIncomeImport(
    csv.read(),
    [...clientNameMap(clients.data)].map(([sourceId, name]) => ({ sourceId, name })),
  );
  const there = alreadyInBooks(
    plan.map(({ body: b }) => [
      sameKey(b.sourceName.toLowerCase(), b.date, Number(b.amount), b.currencyCode),
      b.clientSourceId ?? "",
      b.note,
      b.paymentType.toLowerCase(),
    ]),
    recorded.data ?? [],
  );
  const rows = plan.map((p, i): Planned<PlannedOtherIncome> => ({
    record: p,
    line: p.line,
    name: p.body.sourceName,
    cells: [
      p.body.sourceName,
      dateText(p.body.date),
      p.body.categoryName,
      p.body.paymentType,
      p.body.taxes
        .map((t) => {
          const rate = t.percent ? ` (${t.percent}%)` : "";
          return `${t.name}${rate} ${amountText(t.amount, p.body.currencyCode)}`;
        })
        .join(", "),
      amountText(p.body.amount, p.body.currencyCode),
    ],
    problem: p.problem,
    ask: there[i] ? { why: IN_BOOKS, ticked: false } : undefined,
  }));
  return (
    <CsvImportWindow
      id="other-income-import"
      title="Import Other Income (CSV)"
      noun={["entry", "entries"]}
      intro={
        <>
          Upload a <code>.csv</code> file, such as {guide} or your own from Export Other Income, or
          paste rows. The first line must be a header row. The amount includes any tax, and a client
          is matched by name. Two taxes stand in one cell, like <code>5.00; 10.00</code>.
        </>
      }
      example={
        "date,source,category,amount,taxName,taxAmount,currency\n2026-01-31,Example Shop,Online Sales,115.00,Sales Tax,15.00,USD"
      }
      csv={csv.source}
      heads={[
        { label: "Source" },
        { label: "Date" },
        { label: "Category" },
        { label: "Method" },
        { label: "Taxes" },
        { label: "Amount", num: true },
      ]}
      rows={rows}
      lookup={{
        isFetching: clients.isFetching || recorded.isFetching,
        error: clients.error ?? recorded.error,
      }}
      askAll={(n) => `Also import ${plural(n, "entry", "entries")} already in BosBooks`}
      save={({ record }, requestId) => create("otherIncomes", record.body, requestId)}
      refresh={["otherIncomes"]}
      onClose={onClose}
    />
  );
}
