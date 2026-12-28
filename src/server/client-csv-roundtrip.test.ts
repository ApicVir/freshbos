/**
 * Clients → Export Clients, then Import Clients (src/client/lib/client-csv.ts): every client field
 * survives the round trip, and editing a client keeps its shipping address and tax ID.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ClientRow } from "../client/lib/api";
import { CLIENT_CSV_FIELDS, clientCsvRow, planClientImport } from "../client/lib/client-csv";
import { toCsv } from "../client/lib/csv";
import { csvQuestions } from "../shared/csv-import";
import { readImport } from "../shared/csv-import-test-utils";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;

/** The clients a file holds, as Import Clients reads them. */
const plan = (csv: string, known: Array<Partial<ClientRow>> = []) =>
  planClientImport(readImport(csv, CLIENT_CSV_FIELDS).rows, known as ClientRow[]);

const FULL_CLIENT = {
  organization: "Acme Inc.",
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  bus_phone: "+1 555 0100",
  mob_phone: "555 0101",
  home_phone: "555 0102",
  fax: "555 0103",
  currencyCode: "CAD",
  language: "fr",
  p_street: "1 Example Street",
  p_street2: "Suite 2",
  p_city: "Springfield",
  p_province: "ON",
  p_code: "A1A 1A1",
  p_country: "Canada",
  s_street: "2 Shipping Road",
  s_street2: "Unit 3",
  s_city: "Shelbyville",
  s_province: "QC",
  s_code: "B2B 2B2",
  s_country: "Canada",
  vat_name: "GST",
  vat_number: "123456789",
  note: "Prefers email, net 30",
};

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function listed(app: NonNullable<typeof t>, sourceId: string) {
  const list = any((await app.request("GET", "/api/resources/clients")).json).data as any[];
  return list.find((c) => c.sourceId === sourceId);
}

describe("client CSV", () => {
  it("exports every client field and imports it back unchanged", async () => {
    const app = await setupOwner();
    const created = any((await app.request("POST", "/api/resources/clients", FULL_CLIENT)).json);
    const original = await listed(app, created.data.sourceId);

    const [{ body, problem }] = plan(toCsv([clientCsvRow(original)]));
    expect(problem).toBeUndefined();
    expect(body).toEqual(FULL_CLIENT);

    // Imported into a second BosBooks, the client exports the same row.
    await app.request("DELETE", `/api/resources/clients/${created.data.sourceId}`);
    const again = any((await app.request("POST", "/api/resources/clients", body)).json);
    expect(clientCsvRow(await listed(app, again.data.sourceId))).toEqual(clientCsvRow(original));
  });

  it("reads common header names", () => {
    const [{ body }] = plan(
      "Company,Email,Street,Town,Zip,Country,Tax Number,Favourite Colour\nAcme Inc.,jane@example.com,1 Example Street,Springfield,12345,United States,99-999,Blue\n",
    );
    expect(body).toEqual({
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: "USD",
      p_street: "1 Example Street",
      p_city: "Springfield",
      p_code: "12345",
      p_country: "United States",
      vat_number: "99-999",
    });
  });

  it("finds the currency however its header is written, and asks for the rows without one", () => {
    const asks = (csv: string) => {
      const { table, columns, rows } = readImport(csv, CLIENT_CSV_FIELDS, { currency: "EUR" });
      return [
        csvQuestions(table, CLIENT_CSV_FIELDS, columns).currency,
        ...rows.map((r) => r.values.currencyCode),
      ];
    };
    for (const header of ["Currency", "currencyCode", "currency_code", "CURRENCY CODE"])
      expect(asks(`Company,${header}\nAcme Inc.,cad`), header).toEqual([false, "CAD"]);
    expect(asks("Company,Money\nAcme Inc.,cad")).toEqual([true, "EUR"]);
    expect(asks("Company,Currency\nAcme Inc.,cad\nGlobex,")).toEqual([true, "CAD", "EUR"]);
  });

  it("skips a client who is there, by email or else by name, and says what is wrong with a row", () => {
    const rows = plan(
      "Organization,First Name,Last Name,Email\nAcme Inc.,,,JANE@example.com\nACME INC.,,,\nAcme Inc.,,,other@example.com\n,Sam,Lee,\n,,,sam@example.com\nGlobex,,,not an address\n",
      [
        { organization: "Acme Inc.", email: "jane@example.com" },
        { firstName: "Sam", lastName: "Lee" },
      ],
    );
    expect(rows.map((c) => c.exists)).toEqual([true, true, false, true, false, false]);
    expect(rows.map((c) => c.problem)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      "Needs an organization or a name",
      '"not an address" isn\'t an email address',
    ]);
  });

  it("keeps the shipping address, tax ID and phones when a client is edited", async () => {
    const app = await setupOwner();
    const created = any(
      (await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json,
    );
    const id = created.data.sourceId;
    const edit = { ...FULL_CLIENT };
    expect((await app.request("PUT", `/api/resources/clients/${id}`, edit)).status).toBe(200);
    const row = clientCsvRow(await listed(app, id));
    expect(plan(toCsv([row]))[0].body).toEqual(FULL_CLIENT);
    // A partial edit leaves the rest alone.
    await app.request("PUT", `/api/resources/clients/${id}`, { note: "Changed" });
    const after = plan(toCsv([clientCsvRow(await listed(app, id))]))[0].body;
    expect(after).toEqual({ ...FULL_CLIENT, note: "Changed" });
  });
});
