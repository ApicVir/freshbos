/**
 * Import Invoices (Invoices → More Actions) reads another invoicing app's CSV export (#1251). Rows
 * with the same invoice number are one invoice with a line each; a row without a number is a draft of
 * its own. Everything is worked out before anything is created: which invoices are ready, which can't
 * be imported and why, and which would differ from the file (only imported when the person says so).
 *
 * Header names come from the apps' public docs: QuickBooks' import guide (*InvoiceNo, ItemRate…),
 * Harvest's line item export (Item Unit Price…), Invoice Ninja's export (Item Cost, Invoice Public
 * Notes…), and the field names of the Zoho Invoice, Xero and Wave APIs.
 */
import { readCsvAmount } from "../../shared/csv-amount";
import type { AmountFormat } from "../../shared/csv-amount";
import { csvColumn, headerKey, withoutGuard } from "../../shared/csv-import";
import type { CsvColumns, CsvField, CsvRow, CsvTable } from "../../shared/csv-import";
import { computeDocumentMath } from "../../shared/document-math";
import {
  currencyMinor,
  formatCurrencyMinor,
  normalizeUnitCost,
  roundedCurrencyMinor,
} from "../../shared/money";
import type { ClientRow, InvoiceRow } from "./api";

export type InvoiceCsvField =
  | "number"
  | "client"
  | "email"
  | "issueDate"
  | "dueDate"
  | "item"
  | "description"
  | "quantity"
  | "rate"
  | "amount"
  | "taxName"
  | "taxPercent"
  | "taxAmount"
  | "total"
  | "currency"
  | "notes";

/** The columns, as the window lists them. */
export const INVOICE_CSV_FIELDS: Array<CsvField<InvoiceCsvField>> = [
  {
    key: "number",
    label: "Invoice number",
    aliases: ["invoicenumber", "invoiceno", "invoice#", "invoiceid", "invoiceinvoicenumber"],
  },
  {
    key: "client",
    label: "Client",
    aliases: [
      "client",
      "clientname",
      "customer",
      "customername",
      "contactname",
      "organization",
      "company",
    ],
  },
  {
    key: "email",
    label: "Client email",
    aliases: ["clientemail", "customeremail", "contactemail", "emailaddress", "email"],
  },
  {
    key: "issueDate",
    label: "Issue date",
    type: "date",
    required: true,
    aliases: ["issuedate", "invoicedate", "date"],
  },
  {
    key: "dueDate",
    label: "Due date",
    aliases: ["duedate", "invoiceduedate", "due"],
    type: "date",
  },
  {
    key: "item",
    label: "Item",
    aliases: ["item", "itemname", "itemproductservice", "itemproduct", "product", "itemtype"],
  },
  {
    key: "description",
    label: "Description",
    aliases: ["itemdescription", "itemnotes", "description", "line", "details", "memo"],
  },
  {
    key: "quantity",
    label: "Quantity",
    aliases: ["itemquantity", "quantity", "qty"],
    type: "quantity",
  },
  {
    key: "rate",
    label: "Rate",
    type: "amount",
    aliases: [
      "itemrate",
      "itemunitprice",
      "itemcost",
      "unitamount",
      "unitprice",
      "unitcost",
      "rate",
      "price",
    ],
  },
  {
    key: "amount",
    label: "Amount",
    type: "amount",
    aliases: ["itemamount", "itemtotal", "itemlinetotal", "lineamount", "linetotal", "amount"],
  },
  {
    key: "taxName",
    label: "Tax name",
    aliases: ["taxname", "itemtaxname1", "taxname1", "taxtype"],
  },
  {
    key: "taxPercent",
    label: "Tax percent",
    type: "percent",
    aliases: ["taxpercent", "taxpercentage", "tax%", "taxrate", "itemtaxrate1", "taxrate1"],
  },
  {
    // Compared with the tax BosBooks works out from the percent.
    key: "taxAmount",
    label: "Tax amount",
    type: "amount",
    aliases: [
      "itemtaxamount",
      "linetaxamount",
      "taxamount",
      "itemtax",
      "salestax",
      "taxtotal",
      "tax",
    ],
  },
  {
    key: "total",
    label: "Invoice total",
    aliases: ["invoicetotal", "invoiceamount", "total"],
    type: "amount",
  },
  {
    key: "currency",
    label: "Currency",
    type: "currency",
    required: true,
    aliases: ["currency", "currencycode", "clientcurrency", "cur"],
  },
  { key: "notes", label: "Notes", aliases: ["notes", "invoicepublicnotes", "publicnotes", "memo"] },
];

/** Of each group, the file needs one. */
export const INVOICE_CSV_NEEDS = [
  ["client", "email"],
  ["amount", "rate"],
] as const;

const lc = (v: string) => v.trim().toLowerCase();

/**
 * What the columns' names don't say. One row per invoice with only its total: the total is the
 * amount. Not when a number repeats: each line would then be charged the whole invoice.
 */
export function guessInvoiceColumns(
  columns: CsvColumns<InvoiceCsvField>,
  table: CsvTable,
): CsvColumns<InvoiceCsvField> {
  const found = { ...columns };
  // A column named Tax can hold its name or its percent.
  if (csvColumn(table, columns.taxAmount).some((v) => v.includes("%") || /^\p{L}[^\d]*$/u.test(v)))
    found.taxAmount = "";
  const numbers = csvColumn(table, columns.number).filter(Boolean);
  if (!columns.amount && !columns.rate && new Set(numbers).size === numbers.length)
    found.amount = columns.total;
  return found;
}

export type InvoiceImportLine = {
  name: string;
  description: string;
  qty: number;
  unitCost: number;
  taxName1: string | null;
  taxPercent1: number;
};

export type PlannedInvoice = {
  /** The file line it starts on. */
  line: number;
  /** "" for a row without a number: a draft that takes the next one. */
  number: string;
  clientName: string;
  email: string;
  /** The client it goes to; undefined for one that will be created. */
  client?: ClientRow;
  issueDate: string;
  dueDate: string;
  currency: string;
  notes: string;
  lines: InvoiceImportLine[];
  /** What BosBooks works out, as stored text, and what the file says ("" when it doesn't). */
  total: string;
  fileTotal: string;
  /** It is in the books, maybe archived or deleted: skipped, not an error. */
  exists: boolean;
  /** Why it can't be imported. */
  problem?: string;
  /** Why it wouldn't be the same as in the file: only imported when the person says so. */
  differs?: string;
};

/** Money columns the import doesn't read. */
const UNREAD_MONEY =
  /^(?!is).*discount|surcharge|shippingcharge|adjustment|tax(es|amount|total|rate|percent|percentage)?[23]$/;
const TAX_AMOUNT = /^(item|line|invoice|total)?(sales)?tax(es|amount|total)?1?$/;
const VOID = /^(void|voided|cancell?ed|deleted)$/;

export type InvoiceImportOptions = {
  /** The file, for the columns that aren't imported. */
  table: CsvTable;
  columns: CsvColumns<InvoiceCsvField>;
  /** How the file writes its amounts, "" until it is chosen. */
  amountFormat: AmountFormat | "";
  /** Clients whose name or email is in the file, archived ones too. */
  clients: ClientRow[];
  /** The invoices that have the file's numbers, archived and deleted ones too. */
  usedNumbers: ReadonlyMap<
    string,
    Pick<InvoiceRow, "clientSourceId" | "createDate" | "amount" | "currencyCode">
  >;
  /** Books are locked through this day (YYYY-MM-DD), when the person may read it. */
  lockDate?: string | null;
  /** Dates in messages, in the business's format. */
  formatDate?: (iso: string) => string;
};

/**
 * The clients a row can mean: those with its name, told apart by email. Email alone only counts for a
 * row without a name: two companies can share a bookkeeper's address, and the invoice would land on
 * the wrong one.
 */
function clientLookup(clients: ClientRow[]) {
  const byKey = new Map<string, Map<string, ClientRow>>();
  for (const c of clients)
    for (const key of [
      c.organization ?? "",
      `${c.firstName ?? ""} ${c.lastName ?? ""}`,
      c.email ?? "",
    ].map(lc)) {
      if (!key) continue;
      const known = byKey.get(key);
      if (known) known.set(c.sourceId, c);
      else byKey.set(key, new Map([[c.sourceId, c]]));
    }
  return (name: string, email: string): ClientRow[] => {
    let found = [...(byKey.get(lc(name || email))?.values() ?? [])];
    const sameEmail = found.filter((c) => email && lc(c.email ?? "") === lc(email));
    if (sameEmail.length) found = sameEmail;
    const active = found.filter((c) => Number(c.visibilityState ?? 0) !== 2);
    return active.length ? active : found;
  };
}

/** Every invoice in the file, in its order, from its rows as readCsvRows gives them. */
export function planInvoiceImport(
  rows: Array<CsvRow<InvoiceCsvField>>,
  opts: InvoiceImportOptions,
): PlannedInvoice[] {
  const { headers } = opts.table;
  const cellsOf = new Map(opts.table.rows.map((r) => [r.line, r.cells]));
  const cell = (i: number, header: string) =>
    withoutGuard(cellsOf.get(rows[i].line)?.[headers.indexOf(header)] ?? "");
  const read = new Set<string>(Object.values(opts.columns));
  const unread = headers.filter((h) => !read.has(h));
  const unreadMoney = unread.filter((h) => UNREAD_MONEY.test(headerKey(h)));
  const taxAmounts = headers.filter(
    (h) => h === opts.columns.taxAmount || (!read.has(h) && TAX_AMOUNT.test(headerKey(h))),
  );
  const statuses = headers.filter((h) => /^(invoice)?status$/.test(headerKey(h)));
  const findClients = clientLookup(opts.clients);
  const formatDate = opts.formatDate ?? ((iso: string) => iso);

  const groups = new Map<string, number[]>();
  rows.forEach(({ values: { number } }, i) => {
    const key = number ? `#${number}` : `row ${i}`;
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  });

  const plan = [...groups.values()].map((indexes): PlannedInvoice => {
    const get = (i: number, field: InvoiceCsvField) => rows[i].values[field];
    /** The different values its rows give for a field (many exports only fill the first row). */
    const values = (field: InvoiceCsvField) => [
      ...new Set(indexes.map((i) => get(i, field)).filter(Boolean)),
    ];
    const first = (field: InvoiceCsvField) => values(field)[0] ?? "";
    const number = first("number");
    // Named by its line only when the invoice has several.
    const at = (i: number, text: string) =>
      indexes.length > 1 ? `Line ${rows[i].line}: ${text}` : text;
    const unreadable = indexes.flatMap((i) => rows[i].problems.map((text) => at(i, text)));
    const problems = [...unreadable];
    const differs: string[] = [];

    for (const [field, label] of [
      ["client", "clients"],
      ["email", "client emails"],
      ["currency", "currencies"],
      ["issueDate", "issue dates"],
      ["dueDate", "due dates"],
    ] as const)
      if (new Set(values(field).map(lc)).size > 1)
        problems.push(`Its rows have different ${label}: ${values(field).join(", ")}`);

    const voided = statuses
      .flatMap((h) => indexes.map((i) => cell(i, h)))
      .find((v) => VOID.test(lc(v)));
    if (voided) problems.push(`Marked "${voided}" in the file`);

    const clientName = first("client");
    const email = first("email").split(/[;,\s]+/)[0];
    const found = findClients(clientName, email);
    if (!clientName && !email) problems.push("Missing client");
    else if (found.length > 1)
      // An email in the file has already been tried (findClients).
      problems.push(
        `More than one client matches "${clientName || email}": ${
          clientName && !email
            ? "add the client's email to the file to say which"
            : "in BosBooks, give each its own name or email, then import again"
        }`,
      );

    const [client] = found;
    if (found.length === 1 && clientName && email && client.email && lc(client.email) !== lc(email))
      differs.push(
        `"${clientName}" in BosBooks has the email ${client.email}, not ${email}: if they are two clients, import your clients first`,
      );

    const currency = first("currency");
    const mathOpts = { currency: currency || null };
    const issueDate = first("issueDate");
    const dueDate = first("dueDate");
    // What can't be read is said already, so it isn't missing.
    if (!currency && !unreadable.length) problems.push("Missing currency");
    if (!issueDate && !unreadable.length) problems.push("Missing issue date");
    if (issueDate && dueDate && dueDate < issueDate)
      problems.push("The due date is before the issue date");
    if (issueDate && opts.lockDate && issueDate <= opts.lockDate)
      problems.push(
        `Your books are locked through ${formatDate(opts.lockDate)} (Settings → Accounting)`,
      );

    const lineOf = (i: number): InvoiceImportLine => {
      const { quantity, rate, amount, taxPercent: percent, taxName } = rows[i].values;
      if (taxName && lc(taxName) !== "no tax" && !percent)
        differs.push(at(i, `The tax "${taxName}" has no percent`));
      if (!rate && !amount && !rows[i].problems.length) differs.push(at(i, "No amount"));

      let qty = Number(quantity || "1");
      let unitCost = normalizeUnitCost(rate || "0");
      const lineMinor = () => computeDocumentMath([{ qty, unitCost }], mathOpts).lineMinor[0] ?? 0;
      const exact = !rate || unitCost === Number(rate);
      if (amount && currency) {
        const minor = roundedCurrencyMinor(amount, currency);
        if (!rate && qty) unitCost = normalizeUnitCost(String(Number(amount) / qty));
        if (lineMinor() !== minor) {
          if (rate && exact)
            differs.push(at(i, `${quantity || "1"} × ${rate} isn't the amount, ${amount}`));
          else {
            // A price with more decimals than a line keeps: the amount is what was charged.
            qty = 1;
            unitCost = Number(formatCurrencyMinor(minor, currency));
          }
        }
      } else if (!exact) problems.push(at(i, `The rate ${rate} has more than 4 decimals`));

      const item = get(i, "item");
      const description = get(i, "description");
      return {
        name: item || description || "Services",
        description: item ? description : "",
        qty,
        unitCost,
        taxName1: taxName || (Number(percent) ? "Tax" : null),
        taxPercent1: Number(percent),
      };
    };
    const lines = indexes.map(lineOf);

    const math = computeDocumentMath(
      lines.map((l) => ({ qty: l.qty, unitCost: l.unitCost, taxRate1: l.taxPercent1 })),
      mathOpts,
    );
    const totalMinor = math.subtotalMinor + math.taxMinor;
    const total = currency ? formatCurrencyMinor(totalMinor, currency) : "";

    for (const h of unreadMoney) {
      const value = indexes.map((i) => cell(i, h)).find((v) => /[1-9]/.test(v));
      if (value) differs.push(`"${h}" (${value}) isn't imported`);
    }
    // The tax is worked out from its percent. Every column that says how much it was has to agree.
    for (const h of taxAmounts) {
      // A tax of 0 is one too, and so is what a spreadsheet couldn't work out (#VALUE!).
      const texts = indexes.map((i) => cell(i, h)).filter((text) => /\d|^#/.test(text));
      const { amountFormat } = opts;
      if (!currency || !amountFormat || texts.length === 0) continue;
      const amounts = texts.map((text) => readCsvAmount(text, amountFormat, currency));
      if (amounts.includes(null)) {
        // "10%" in a column named Tax: said by another column too, or lost.
        if (!texts.every((text) => text.includes("%")) || !lines.some((l) => l.taxPercent1))
          differs.push(`"${h}" (${texts.join(" + ")}) isn't imported`);
        continue;
      }
      const minors = amounts.map((amount) => currencyMinor(amount, currency));
      // Each line's own, or the invoice's, often on every row. Some say which in their name.
      const [ofLine, ofInvoice] = [/^(item|line)/, /^(invoice|total)/].map((re) =>
        re.test(headerKey(h)),
      );
      const taxed = minors.filter(Boolean);
      const each = ofInvoice && taxed.length ? taxed : minors;
      const agrees =
        (!ofInvoice && minors.reduce((sum, minor) => sum + minor, 0) === math.taxMinor) ||
        (!ofLine &&
          (ofInvoice || texts.length === indexes.length) &&
          each.every((minor) => minor === math.taxMinor));
      if (!agrees)
        differs.push(
          `The file's tax is ${texts.join(" + ")}, BosBooks works out ${formatCurrencyMinor(math.taxMinor, currency)}`,
        );
    }

    const totals = values("total");
    const fileTotal = first("total");
    if (totals.length > 1) differs.push(`Its rows have different totals: ${totals.join(", ")}`);
    else if (fileTotal && currency && currencyMinor(fileTotal, currency) !== totalMinor)
      differs.unshift(`The file's total is ${fileTotal}, BosBooks works out ${total}`);
    if (!number && !problems.length && totalMinor <= 0)
      problems.push(`Invalid amount "${get(indexes[0], "amount") || get(indexes[0], "rate")}"`);
    else if (totalMinor < 0) problems.push("The total is less than zero: add it as a credit");

    const used = number ? opts.usedNumbers.get(number) : undefined;
    const isThatOne =
      found.some((c) => c.sourceId === used?.clientSourceId) &&
      used?.createDate?.slice(0, 10) === issueDate &&
      used?.currencyCode === currency &&
      // As worked out here, or as the file says: its app can round a tax another way.
      [total, totals.length === 1 && fileTotal].some(
        (t) => t && Number(t) === Number(used?.amount),
      );
    if (used && !isThatOne && !problems.length)
      problems.push(
        "BosBooks has an invoice with this number, but its client, date or total is different: change the number in the file",
      );

    return {
      line: rows[indexes[0]].line,
      number,
      clientName,
      email,
      client: found[0],
      issueDate,
      dueDate,
      currency,
      notes: first("notes"),
      lines,
      total,
      fileTotal,
      exists: Boolean(used) && isThatOne,
      problem: problems.length ? [...new Set(problems)].join("; ") : undefined,
      differs: differs.length ? differs.join("; ") : undefined,
    };
  });

  // One new client with two emails is one client with two contacts, or two clients.
  const emails = new Map<string, string>();
  for (const inv of plan) {
    if (inv.client || !inv.email) continue;
    const key = newClientKey(inv);
    const other = emails.get(key);
    if (other === undefined) emails.set(key, inv.email);
    else if (lc(other) !== lc(inv.email))
      inv.differs = [
        inv.differs,
        `Another invoice has "${inv.clientName}" with the email ${other}: they become one client. If they are two, import your clients first`,
      ]
        .filter(Boolean)
        .join("; ");
  }
  return plan;
}

/** Rows naming the same new client share one: by name (any case), else by email. */
export const newClientKey = (inv: PlannedInvoice) => lc(inv.clientName || inv.email);

/** The body POST /api/resources/clients takes for an invoice's new client. */
export function newClientBody(inv: PlannedInvoice): Record<string, unknown> {
  return { organization: inv.clientName, email: inv.email, currencyCode: inv.currency };
}

/** The body POST /api/resources/invoices takes. */
export function importedInvoiceBody(
  inv: PlannedInvoice,
  clientSourceId: string,
  status: "sent" | "draft",
): Record<string, unknown> {
  return {
    clientSourceId,
    currencyCode: inv.currency,
    ...(inv.issueDate ? { createDate: inv.issueDate } : {}),
    ...(inv.dueDate ? { dueDate: inv.dueDate } : {}),
    ...(inv.notes ? { notes: inv.notes } : {}),
    lines: inv.lines,
    ...(inv.number
      ? {
          invoiceNumber: inv.number,
          status,
          // History: it sends no reminders and gains no late fee. `late_fee: null` is "none" for this
          // invoice; `lateFee: null` would take the client's, and a switched-off fee would become it.
          lateReminders: [],
          late_fee: null,
        }
      : { status: "draft" }),
  };
}
