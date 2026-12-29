import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { importDomainRecord } from "./index";
import { importRecordBatch, recordSourceExport } from "./records";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function ctx() {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  return {
    sqlite,
    importedAt: "2026-01-01T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

const credit = {
  creditid: 7,
  id: 7,
  clientid: 3,
  credit_number: "0000007",
  credit_type: "Overpayment",
  amount: { amount: "40.95", code: "USD" },
  paid: { amount: "40.95", code: "USD" },
  create_date: "2024-03-10",
};
const payment = {
  paymentid: 11,
  id: 11,
  invoiceid: 5,
  clientid: 3,
  overpaymentid: 7,
  amount: { amount: "300.00", code: "USD" },
  date: "2024-03-10",
  type: "Check",
};

function linked() {
  const row = sqlite!
    .prepare("SELECT credit_type AS type, raw_json AS raw FROM credit_notes WHERE source_id = '7'")
    .get() as { type: string; raw: string };
  const raw = JSON.parse(row.raw);
  return [row.type, raw.overpayment_invoice_source_id ?? null, raw.overpayment_source ?? null];
}

describe("importing FreshBooks overpayment credits", () => {
  it("maps the Overpayment credit type onto the app's overpayment credit, linked to the invoice (credit first)", () => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", credit);
    expect(linked()).toEqual(["overpayment", null, "freshbooks"]);
    importDomainRecord(c, "payments", payment);
    expect(linked()).toEqual(["overpayment", "5", "freshbooks"]);
  });

  it("links it when the payment was imported first", () => {
    const c = ctx();
    importDomainRecord(c, "payments", payment);
    importDomainRecord(c, "creditNotes", credit);
    expect(linked()).toEqual(["overpayment", "5", "freshbooks"]);
  });

  it("leaves other credit types alone", () => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", { ...credit, credit_type: "Goodwill" });
    importDomainRecord(c, "payments", payment);
    const row = sqlite!
      .prepare("SELECT credit_type AS type, raw_json AS raw FROM credit_notes")
      .get() as { type: string; raw: string };
    expect(row.type).toBe("Goodwill");
    expect(JSON.parse(row.raw).overpayment_invoice_source_id).toBeUndefined();
  });
});

describe("importing a credit's remaining amount", () => {
  // Intl reports no decimals for HUF and IQD; invoices keep 2 and 3 (src/shared/currencies.ts).
  it.each([
    ["HUF", "1000.40", "0.10", "1000.30"],
    ["IQD", "1000.400", "0.100", "1000.300"],
  ])("keeps the decimals invoices keep in %s", (code, amount, paid, remaining) => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", {
      ...credit,
      credit_type: "Goodwill",
      amount: { amount, code },
      paid: { amount: paid, code },
    });
    expect(
      sqlite!.prepare("SELECT remaining_amount AS r FROM credit_notes WHERE source_id = '7'").get(),
    ).toEqual({ r: remaining });
  });

  it("keeps the full amount remaining when paid is null or omitted", () => {
    const c = ctx();
    const { paid: _omitted, ...withoutPaid } = credit;
    importDomainRecord(c, "creditNotes", {
      ...withoutPaid,
      creditid: 8,
      id: 8,
      credit_type: "Goodwill",
      amount: { amount: "250.00", code: "USD" },
      paid: null,
    });
    importDomainRecord(c, "creditNotes", {
      ...withoutPaid,
      creditid: 9,
      id: 9,
      credit_type: "Goodwill",
      amount: { amount: "1000", code: "JPY" },
    });
    importDomainRecord(c, "creditNotes", {
      ...withoutPaid,
      creditid: 10,
      id: 10,
      credit_type: "Goodwill",
      amount: { amount: "50.250", code: "KWD" },
      paid: null,
    });
    expect(
      sqlite!
        .prepare(
          "SELECT source_id AS id, remaining_amount AS r FROM credit_notes ORDER BY CAST(source_id AS INTEGER)",
        )
        .all(),
    ).toEqual([
      { id: "8", r: "250.00" },
      { id: "9", r: "1000" },
      { id: "10", r: "50.250" },
    ]);
  });
});

/**
 * Only a goodwill credit's lines say how much of it is tax, so importRecordBatch leaves out one
 * whose lines it can't use (creditNoteLinesMissing) instead of importing it as untaxed sales.
 */
describe("importing a goodwill credit's lines", () => {
  const usd = (amount: string) => ({ amount, code: "USD" });
  const goodwill = { ...credit, credit_type: "goodwill", amount: usd("105.00"), paid: usd("0.00") };
  const TAXED = { amount: usd("100.00"), taxName1: "GST", taxAmount1: "5" };
  const UNTAXED = { amount: usd("105.00") };
  const SPLIT = [{ amount: "100.00", tax: "5.00" }];
  const LEFT_OUT = "left out";

  /** Imports one export's credits and returns the ids it reports as not imported. */
  function importCredits(
    c: ReturnType<typeof ctx>,
    exportId: string,
    records: unknown[],
    mode: "merge" | "refresh" = "merge",
  ) {
    recordSourceExport(c.sqlite, { id: exportId, createdAt: c.importedAt });
    const result = importRecordBatch(c, { exportId, mode }, "creditNotes", records);
    return (result.failed ?? []).map((f) => f.id);
  }
  /** The credit's stored lines: the amount and the tax worked out from its rate. */
  const stored = (id: number) =>
    sqlite!
      .prepare(
        `SELECT amount, tax_amount_1 AS tax FROM credit_note_lines
          WHERE credit_note_source_id = ? ORDER BY id`,
      )
      .all(String(id)) as Array<{ amount: string; tax: string }>;

  // The lines of a 105.00 credit, and the first line's tax once imported.
  const cases: Array<[string, unknown, string]> = [
    ["a taxed line", [TAXED], "5.00"],
    ["an untaxed line with no tax fields", [UNTAXED], "0.00"],
    ["a named tax at a zero rate", [{ ...UNTAXED, taxName1: "GST", taxAmount1: "0" }], "0.00"],
    ["a rate without a tax name", [{ ...TAXED, taxName1: "" }], "5.00"],
    ["a taxed line and a zero line", [TAXED, { ...UNTAXED, amount: usd("0.00") }], "5.00"],
    [
      "a quantity and unit cost in place of an amount",
      [{ ...TAXED, amount: undefined, qty: "2", unit_cost: usd("50.00") }],
      "5.00",
    ],
    ["no lines field", undefined, LEFT_OUT],
    ["null lines", null, LEFT_OUT],
    ["an empty list", [], LEFT_OUT],
    ["a null line", [null], LEFT_OUT],
    ["a non-numeric amount", [{ ...TAXED, amount: usd("not-an-amount") }], LEFT_OUT],
    [
      "no amount and a non-numeric unit cost",
      [{ ...TAXED, amount: undefined, unit_cost: usd("not-an-amount") }],
      LEFT_OUT,
    ],
    ["a named tax at a non-numeric rate", [{ ...TAXED, taxAmount1: "unknown" }], LEFT_OUT],
    ["a named tax without a rate", [{ ...TAXED, taxAmount1: undefined }], LEFT_OUT],
    ["a named second tax without a rate", [{ ...TAXED, taxName2: "PST" }], LEFT_OUT],
    ["an unnamed second tax at a non-numeric rate", [{ ...TAXED, taxAmount2: "?" }], LEFT_OUT],
  ];

  it("imports usable lines and leaves out a credit whose lines are missing or invalid", () => {
    // One batch: credit 100 has the first case's lines, 101 the second's, and so on.
    const failed = importCredits(
      ctx(),
      "x",
      cases.map(([, lines], i) => ({ ...goodwill, id: 100 + i, creditid: 100 + i, lines })),
    );
    const outcome = cases.map(([label], i) => [
      label,
      failed.includes(String(100 + i)) ? LEFT_OUT : stored(100 + i)[0]?.tax,
    ]);
    expect(outcome).toEqual(cases.map(([label, , expected]) => [label, expected]));
  });

  it("an older export has no lines: money on account and a deleted credit still import, and a split is never replaced", () => {
    const c = ctx();
    // `goodwill` (credit 7) has no lines, like every credit in an export made before they were asked for.
    const overpayment = { ...credit, id: 8, creditid: 8 };
    const deleted = { ...goodwill, id: 9, creditid: 9, vis_state: 1 };
    expect(importCredits(c, "older", [goodwill, overpayment, deleted])).toEqual(["7"]);
    expect(
      sqlite!.prepare("SELECT source_id AS id FROM credit_notes ORDER BY source_id").all(),
    ).toEqual([{ id: "8" }, { id: "9" }]);

    // A newer export has the lines.
    expect(importCredits(c, "newer", [{ ...goodwill, lines: [TAXED] }])).toEqual([]);
    expect(stored(7)).toEqual(SPLIT);

    // A refresh from an export without them changes nothing.
    expect(importCredits(c, "older-again", [goodwill], "refresh")).toEqual(["7"]);
    expect(stored(7)).toEqual(SPLIT);
  });
});
