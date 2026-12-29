/**
 * The client CSV: every column Export Clients writes, and how Import Clients reads it back, so an
 * export → import round trip keeps every client field (contact details, billing and shipping
 * address, tax ID, PO number, currency, language and notes).
 *
 * FreshBooks parity: its client import maps name, email, phone and the address fields (Address
 * Line 1/2, City, State, Zip Code, Country); https://support.freshbooks.com/hc/en-us/articles/360003248452.
 * Header names are matched with common aliases (a FreshBooks export, "Company", "Street"…).
 */
import type { CsvField, CsvRow } from "../../shared/csv-import";
import type { ClientRow } from "./api";

/** A field of the client body the API accepts (src/server/repositories/resources.ts, clients). */
type ClientField =
  | "organization"
  | "firstName"
  | "lastName"
  | "email"
  | "bus_phone"
  | "mob_phone"
  | "home_phone"
  | "fax"
  | "currencyCode"
  | "language"
  | "p_street"
  | "p_street2"
  | "p_city"
  | "p_province"
  | "p_code"
  | "p_country"
  | "s_street"
  | "s_street2"
  | "s_city"
  | "s_province"
  | "s_code"
  | "s_country"
  | "vat_name"
  | "vat_number"
  | "po_number"
  | "note";

type Column = {
  header: string;
  field: ClientField;
  /** Other header names an imported file may use. */
  aliases: string[];
  /** The stored column (camelCase) to read when the raw JSON has no value. */
  column?: string;
};

export const CLIENT_CSV_COLUMNS: Column[] = [
  {
    header: "Organization",
    field: "organization",
    aliases: ["company", "company name", "business", "organisation"],
    column: "organization",
  },
  {
    header: "First Name",
    field: "firstName",
    aliases: ["firstname", "first", "fname"],
    column: "firstName",
  },
  {
    header: "Last Name",
    field: "lastName",
    aliases: ["lastname", "last", "lname"],
    column: "lastName",
  },
  { header: "Email", field: "email", aliases: ["email address", "contact email"], column: "email" },
  {
    header: "Phone",
    field: "bus_phone",
    aliases: ["phone number", "telephone", "business phone", "phone (business)"],
    column: "busPhone",
  },
  {
    header: "Mobile Phone",
    field: "mob_phone",
    aliases: ["mobile", "cell", "cell phone", "phone (mobile)"],
    column: "mobPhone",
  },
  { header: "Home Phone", field: "home_phone", aliases: ["phone (home)"], column: "homePhone" },
  { header: "Fax", field: "fax", aliases: [], column: "fax" },
  { header: "Currency", field: "currencyCode", aliases: ["currency code"], column: "currencyCode" },
  { header: "Language", field: "language", aliases: ["language code"], column: "language" },
  {
    header: "Address Line 1",
    field: "p_street",
    aliases: [
      "address",
      "street",
      "street address",
      "street 1",
      "billing street",
      "billing address",
    ],
    column: "pStreet",
  },
  {
    header: "Address Line 2",
    field: "p_street2",
    aliases: ["street 2", "street2", "billing street 2"],
    column: "pStreet2",
  },
  { header: "City", field: "p_city", aliases: ["billing city", "town"], column: "pCity" },
  {
    header: "State/Province",
    field: "p_province",
    aliases: ["state", "province", "region", "billing state", "billing province"],
    column: "pProvince",
  },
  {
    header: "Postal Code",
    field: "p_code",
    aliases: [
      "zip",
      "zip code",
      "postal",
      "postcode",
      "zip/postal code",
      "billing postal code",
      "billing zip",
    ],
    column: "pCode",
  },
  { header: "Country", field: "p_country", aliases: ["billing country"], column: "pCountry" },
  {
    header: "Shipping Address Line 1",
    field: "s_street",
    aliases: ["shipping street", "shipping address", "shipping street 1"],
    column: "sStreet",
  },
  {
    header: "Shipping Address Line 2",
    field: "s_street2",
    aliases: ["shipping street 2"],
    column: "sStreet2",
  },
  { header: "Shipping City", field: "s_city", aliases: [], column: "sCity" },
  {
    header: "Shipping State/Province",
    field: "s_province",
    aliases: ["shipping state", "shipping province"],
    column: "sProvince",
  },
  {
    header: "Shipping Postal Code",
    field: "s_code",
    aliases: ["shipping zip", "shipping zip code", "shipping postcode"],
    column: "sCode",
  },
  { header: "Shipping Country", field: "s_country", aliases: [], column: "sCountry" },
  {
    header: "Tax Name",
    field: "vat_name",
    aliases: ["vat name", "tax id name"],
    column: "vatName",
  },
  {
    header: "Tax ID",
    field: "vat_number",
    aliases: ["tax number", "vat number", "vat", "business number", "tax id number"],
    column: "vatNumber",
  },
  {
    header: "PO Number",
    field: "po_number",
    aliases: ["po", "po #", "purchase order", "purchase order number"],
    column: "poNumber",
  },
  { header: "Notes", field: "note", aliases: ["note", "internal notes"], column: "note" },
];

/** The same columns, as Import Clients reads them. */
export const CLIENT_CSV_FIELDS: Array<CsvField<ClientField>> = CLIENT_CSV_COLUMNS.map(
  ({ header, field, aliases }) => ({
    key: field,
    label: header,
    aliases: [header, ...aliases],
    ...(field === "currencyCode" ? { type: "currency", required: true } : {}),
  }),
);
/** Of each group, the file needs one. */
export const CLIENT_CSV_NEEDS = [["organization", "firstName", "lastName"]] as const;

export type PlannedClient = {
  line: number;
  name: string;
  /** For POST /api/resources/clients: what the file leaves empty is left out. */
  body: Partial<Record<ClientField, string>>;
  problem?: string;
  exists: boolean;
};

const lc = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
export const clientLabel = (c: {
  organization?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}) => c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ");

/** Every client in the file. One whose email, or name without an email, is known already isn't added again. */
export function planClientImport(
  rows: Array<CsvRow<ClientField>>,
  known: ClientRow[],
): PlannedClient[] {
  const emails = new Set(known.map((c) => lc(c.email)).filter(Boolean));
  const names = new Set(known.map((c) => lc(clientLabel(c))).filter(Boolean));
  return rows.map(({ line, values, problems }) => {
    const { email } = values;
    const name = clientLabel(values);
    const why = [...problems];
    if (!name) why.push("Needs an organization or a name");
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      why.push(`"${email}" isn't an email address`);
    const exists = email ? emails.has(lc(email)) : names.has(lc(name));
    if (email) emails.add(lc(email));
    if (name) names.add(lc(name));
    return {
      line,
      name: name || email,
      body: Object.fromEntries(Object.entries(values).filter(([, v]) => v)),
      problem: why.join("; ") || undefined,
      exists,
    };
  });
}

type ClientLike = Record<string, unknown> & { rawJson?: unknown };

/** One client as an export row, keyed by header, in CLIENT_CSV_COLUMNS order. */
export function clientCsvRow(client: ClientLike): Record<string, string> {
  const raw =
    client.rawJson && typeof client.rawJson === "object"
      ? (client.rawJson as Record<string, unknown>)
      : {};
  const rawKey: Partial<Record<ClientField, string>> = {
    organization: "organization",
    firstName: "fname",
    lastName: "lname",
    currencyCode: "currency_code",
  };
  const out: Record<string, string> = {};
  for (const col of CLIENT_CSV_COLUMNS) {
    const stored = col.column ? client[col.column] : undefined;
    const fromRaw = raw[rawKey[col.field] ?? col.field];
    const value =
      stored !== undefined && stored !== null && stored !== "" ? stored : (fromRaw ?? "");
    out[col.header] = typeof value === "string" || typeof value === "number" ? String(value) : "";
  }
  // The phone the list shows when no business phone was split out.
  if (!out.Phone && !out["Mobile Phone"] && typeof client.phone === "string")
    out.Phone = client.phone;
  return out;
}
