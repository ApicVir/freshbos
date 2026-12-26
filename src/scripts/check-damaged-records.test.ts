import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase } from "../db/client";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../server/test-utils";
import { findDamagedRecords, formatDamagedRecordsReport } from "./lib/check-damaged-records";

let dir: string;
const saved = { argv: process.argv, env: { ...process.env } };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "freshbos-damaged-"));
  process.env.DATABASE_URL = path.join(dir, "freshbos.sqlite");
  process.env.FRESHBOS_DATA_DIR = path.join(dir, "data");
  process.exitCode = undefined;
});

afterEach(() => {
  process.argv = saved.argv;
  process.env = { ...saved.env };
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function seedCleanBooks(dbPath: string) {
  const { sqlite, db } = createDatabase(dbPath);
  sqlite
    .prepare(
      `INSERT INTO business_settings (business_source_id, company_name, base_currency, raw_json)
       VALUES ('b-1', 'Initech Studio', 'USD', '{"timezone":"UTC","expenseTaxRecoverable":true}')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO clients (source_id, organization, currency_code, visibility_state, raw_json)
       VALUES ('c1', 'Acme Corp', 'USD', 0, '{}'), ('c2', 'Globex LLC', 'USD', 0, '{}')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO taxes (source_id, name, amount, compound, visibility_state, raw_json)
       VALUES ('t1', 'GST', '5', 0, 0, '{}')`,
    )
    .run();
  // One $250.00 + $12.50 GST invoice ($262.50 total)
  sqlite
    .prepare(
      `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
       VALUES ('inv-1', 'c1', '0001', 'paid', 'USD', '262.50', '262.50', '0.00', '2025-05-10', 0, '{}')`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
       VALUES ('inv-1', 1, 'Consulting', '1', '250.00', '250.00', 'GST', '5', '12.50', '{}')`,
    )
    .run();
  // Normal payment matching invoice client.
  sqlite
    .prepare(
      `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
       VALUES ('pay-1', 'inv-1', 'c1', 'Check', 'USD', '131.25', '2025-05-15', '2025-05-15T10:00:00Z', 0, '{}')`,
    )
    .run();
  // A second identical payment 3 hours later (NOT saved close together -> not flagged as likely repeat).
  sqlite
    .prepare(
      `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
       VALUES ('pay-2', 'inv-1', 'c1', 'Check', 'USD', '131.25', '2025-05-15', '2025-05-15T13:00:00Z', 0, '{}')`,
    )
    .run();
  // Checkout link payment (no invoice, legitimately from a checkout link).
  sqlite
    .prepare(
      `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, note, currency_code, amount, date, updated_at, visibility_state, raw_json)
       VALUES ('pay-checkout', NULL, 'c1', 'Stripe', 'Paid online via checkout link', 'USD', '50.00', '2025-05-16', '2025-05-16T10:00:00Z', 0, '{"checkout_link_source_id":"cl-1"}')`,
    )
    .run();
  // Normal-sized tax payment ($12.50 for Q2).
  sqlite
    .prepare(
      `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at, updated_at)
       VALUES ('tp-1', 'GST', '2025-07-15', 1250, 'USD', '2025-04-01', '2025-06-30', '2025-07-15T10:00:00Z', '2025-07-15T10:00:00Z')`,
    )
    .run();
  return { sqlite, db };
}

describe("findDamagedRecords", () => {
  it("reports nothing on clean books", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedCleanBooks(dbPath);
    try {
      const result = findDamagedRecords(db, sqlite);
      expect(result.findings).toEqual([]);
      const text = formatDamagedRecordsReport(result);
      expect(text.toLowerCase()).not.toContain("wrong");
    } finally {
      sqlite.close();
    }
  });

  it("finds all four kinds of potentially damaged records, labels them 'worth a look', and never says 'wrong'", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedCleanBooks(dbPath);
    try {
      // 1) Likely repeat: two payments with same client, amount, date and type saved 15 seconds apart.
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
           VALUES ('pay-dup-1', 'inv-1', 'c1', 'Bank Transfer', 'USD', '75.00', '2025-05-20', '2025-05-20T14:00:00Z', 0, '{}'),
                  ('pay-dup-2', 'inv-1', 'c1', 'Bank Transfer', 'USD', '75.00', '2025-05-20', '2025-05-20T14:00:15Z', 0, '{}')`,
        )
        .run();
      // Soft-deleted repeat should NOT be flagged.
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
           VALUES ('pay-del-1', 'inv-1', 'c1', 'Cash', 'USD', '20.00', '2025-05-21', '2025-05-21T14:00:00Z', 0, '{}'),
                  ('pay-del-2', 'inv-1', 'c1', 'Cash', 'USD', '20.00', '2025-05-21', '2025-05-21T14:00:05Z', 1, '{}')`,
        )
        .run();

      // 2) Payment whose client isn't its invoice's client (moved invoice left payment behind).
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
           VALUES ('pay-other-client', 'inv-1', 'c2', 'Check', 'USD', '40.00', '2025-05-22', '2025-05-22T10:00:00Z', 0, '{}')`,
        )
        .run();

      // 3) Payment with no invoice and no credit.
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, invoice_source_id, client_source_id, credit_note_source_id, from_credit, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
           VALUES ('pay-orphan', NULL, 'c1', NULL, 0, 'Check', 'USD', '99.00', '2025-05-23', '2025-05-23T10:00:00Z', 0, '{}')`,
        )
        .run();

      // 4) Tax payment that looks 100 times too big ("12,50" saved as 1,250.00 vs 12.50 GST billed).
      sqlite
        .prepare(
          `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at, updated_at)
           VALUES ('tp-100x', 'GST', '2025-07-20', 125000, 'USD', '2025-04-01', '2025-06-30', '2025-07-20T10:00:00Z', '2025-07-20T10:00:00Z')`,
        )
        .run();

      const result = findDamagedRecords(db, sqlite);
      const kinds = new Set(result.findings.map((f) => f.kind));
      expect(kinds).toEqual(
        new Set([
          "likely_repeat",
          "payment_client_mismatch",
          "payment_without_invoice_or_credit",
          "tax_payment_100x",
        ]),
      );
      expect(result.findings.every((f) => f.status === "worth a look")).toBe(true);
      expect(result.findings.some((f) => f.recordIds.includes("pay-del-2"))).toBe(false);

      const text = formatDamagedRecordsReport(result);
      expect(text.toLowerCase()).toContain("worth a look");
      expect(text.toLowerCase()).not.toContain("wrong");
    } finally {
      sqlite.close();
    }
  });

  it("leaves a payment alone when the client has its credit, and lists it once that credit is deleted", () => {
    const { sqlite, db } = seedCleanBooks(process.env.DATABASE_URL!);
    try {
      sqlite
        .prepare(
          `INSERT INTO payments (source_id, client_source_id, type, currency_code, amount, date, updated_at, visibility_state, raw_json)
           VALUES ('pay-account', 'c1', 'Check', 'USD', '200.00', '2025-05-24', '2025-05-24T10:00:00Z', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO credit_notes (source_id, client_source_id, credit_type, currency_code, amount, visibility_state, raw_json)
           VALUES ('credit-1', 'c1', 'overpayment', 'USD', '200.00', 0, '{"overpayment_payment_source_id":"pay-account"}')`,
        )
        .run();
      expect(findDamagedRecords(db, sqlite).findings).toEqual([]);

      sqlite.prepare("UPDATE credit_notes SET visibility_state = 1").run();
      expect(findDamagedRecords(db, sqlite).findings.map((f) => f.recordIds)).toEqual([
        ["pay-account"],
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("lists every kind of record saved twice in BosBooks, also when one of the two changed since", async () => {
    const app = createTestApp();
    try {
      await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
      const post = async (path: string, body: unknown) => {
        const r = await app.request("POST", path, body);
        expect(r.status, `${path} ${JSON.stringify(r.json)}`).toBeLessThan(300);
        return (r.json.data ?? r.json) as { sourceId: string };
      };
      const client = await post("/api/resources/clients", { organization: "Acme Inc." });
      const bill = await post("/api/resources/bills", {
        amount: "100.00",
        issueDate: "2026-02-01",
      });
      const twice: Array<[string, string, Record<string, unknown>]> = [
        [
          "invoices",
          "/api/resources/invoices",
          {
            clientSourceId: client.sourceId,
            createDate: "2026-02-01",
            lines: [{ name: "Work", quantity: "1", unitCost: "100.00" }],
          },
        ],
        [
          "bill_payments",
          "/api/resources/billPayments",
          { billSourceId: bill.sourceId, amount: "30.00", date: "2026-02-03" },
        ],
        [
          "credit_notes",
          "/api/resources/creditNotes",
          {
            clientSourceId: client.sourceId,
            date: "2026-02-04",
            creditType: "goodwill",
            lines: [{ name: "Credit", quantity: "1", unitCost: "15.00" }],
          },
        ],
        ["expenses", "/api/expenses", { vendor: "Initech", amount: "9.00", date: "2026-02-05" }],
        [
          "tax_payments",
          "/api/tax-payments",
          { taxName: "GST", amount: "12.50", date: "2026-02-06" },
        ],
      ];
      for (const [, path, body] of twice) {
        await post(path, body);
        await post(path, body);
      }
      // One of the two invoices was sent the next day.
      app.sqlite
        .prepare(
          "UPDATE invoices SET status = 'sent', updated_at = '2099-01-01T00:00:00.000Z' WHERE source_id = (SELECT MIN(source_id) FROM invoices)",
        )
        .run();
      const { findings } = findDamagedRecords(
        app.db as unknown as Parameters<typeof findDamagedRecords>[0],
        app.sqlite as unknown as Parameters<typeof findDamagedRecords>[1],
      );
      expect(findings.filter((f) => f.kind === "likely_repeat").map((f) => f.table)).toEqual(
        expect.arrayContaining(twice.map(([table]) => table)),
      );
    } finally {
      app.close();
    }
  });

  it("finds a tax payment 100 times too big when nobody typed the period it is for", () => {
    const { sqlite, db } = seedCleanBooks(process.env.DATABASE_URL!);
    try {
      // The year's GST is $600.00, paid in quarters; "150,00" was saved as 15,000.00.
      sqlite
        .prepare(
          "UPDATE invoice_lines SET unit_cost_amount = '12000.00', amount = '12000.00', tax_amount_1 = '600.00'",
        )
        .run();
      sqlite.prepare("UPDATE invoices SET amount = '12600.00', paid_amount = '12600.00'").run();
      const pay = sqlite.prepare(
        `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, created_at, updated_at)
         VALUES (?, 'GST', ?, ?, 'USD', ?, ?)`,
      );
      for (const [id, date, minor] of [
        ["q1", "2025-04-15", 15000],
        ["q2", "2025-07-16", 1500000],
        ["q3", "2025-10-15", 15000],
      ] as const)
        pay.run(id, date, minor, `${date}T10:00:00Z`, `${date}T10:00:00Z`);
      expect(
        findDamagedRecords(db, sqlite)
          .findings.filter((f) => f.kind === "tax_payment_100x")
          .flatMap((f) => f.recordIds),
      ).toEqual(["q2"]);
    } finally {
      sqlite.close();
    }
  });

  it("handles KWD (3 decimals) and JPY (0 decimals) tax payments and leaves the database byte-for-byte identical via CLI", async () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite } = seedCleanBooks(dbPath);
    // KWD invoice with 1.250 KWD tax, and a 100x tax payment (125.000 KWD = 125000 fils).
    sqlite
      .prepare(
        `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
         VALUES ('inv-kwd', 'c1', 'KWD-1', 'paid', 'KWD', '26.250', '26.250', '0.000', '2025-05-10', 0, '{}')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
         VALUES ('inv-kwd', 1, 'Service', '1', '25.000', '25.000', 'GST', '5', '1.250', '{}')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at, updated_at)
         VALUES ('tp-kwd-100x', 'GST', '2025-07-20', 125000, 'KWD', '2025-04-01', '2025-06-30', '2025-07-20T10:00:00Z', '2025-07-20T10:00:00Z')`,
      )
      .run();
    sqlite.close();

    const beforeBytes = readFileSync(dbPath);
    let printed = "";
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      printed += `${String(msg)}\n`;
    });
    process.argv = ["node", "check-damaged-records.ts"];
    vi.resetModules();
    await import("./check-damaged-records");
    const afterBytes = readFileSync(dbPath);

    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(printed).toContain("tp-kwd-100x");
    expect(printed.toLowerCase()).toContain("worth a look");
    expect(printed.toLowerCase()).not.toContain("wrong");
  });

  it("catches JPY 100x tax payments, negative 100x refunds, and peer-median outliers", () => {
    const dbPath = process.env.DATABASE_URL!;
    const { sqlite, db } = seedCleanBooks(dbPath);
    try {
      // JPY invoice with 100 JPY tax, and a 100x payment (10,000 JPY).
      sqlite
        .prepare(
          `INSERT INTO invoices (source_id, client_source_id, invoice_number, status, currency_code, amount, paid_amount, outstanding, create_date, visibility_state, raw_json)
           VALUES ('inv-jpy', 'c1', 'JPY-1', 'paid', 'JPY', '1100', '1100', '0', '2025-05-10', 0, '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO invoice_lines (invoice_source_id, position, name, quantity, unit_cost_amount, amount, tax_name_1, tax_rate_1, tax_amount_1, raw_json)
           VALUES ('inv-jpy', 1, 'Work', '1', '1000', '1000', 'Consumption', '10', '100', '{}')`,
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at, updated_at)
           VALUES ('tp-jpy-100x', 'Consumption', '2025-07-20', 10000, 'JPY', '2025-04-01', '2025-06-30', '2025-07-20T10:00:00Z', '2025-07-20T10:00:00Z')`,
        )
        .run();
      // Negative 100x tax refund in USD.
      sqlite
        .prepare(
          `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at, updated_at)
           VALUES ('tp-neg-100x', 'GST', '2025-07-25', -125000, 'USD', '2025-04-01', '2025-06-30', '2025-07-25T10:00:00Z', '2025-07-25T10:00:00Z')`,
        )
        .run();
      // Peer-median fallback for a tax with no sales in the period (two normal $50 payments and one $5,000 payment).
      sqlite
        .prepare(
          `INSERT INTO tax_payments (source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at, updated_at)
           VALUES ('tp-peer-1', 'PST', '2024-04-10', 5000, 'USD', '2024-01-01', '2024-03-31', '2024-04-10T10:00:00Z', '2024-04-10T10:00:00Z'),
                  ('tp-peer-2', 'PST', '2024-07-10', 5000, 'USD', '2024-04-01', '2024-06-30', '2024-07-10T10:00:00Z', '2024-07-10T10:00:00Z'),
                  ('tp-peer-100x', 'PST', '2024-10-10', 500000, 'USD', '2024-07-01', '2024-09-30', '2024-10-10T10:00:00Z', '2024-10-10T10:00:00Z')`,
        )
        .run();

      const result = findDamagedRecords(db, sqlite);
      const flaggedIds = result.findings
        .filter((f) => f.kind === "tax_payment_100x")
        .flatMap((f) => f.recordIds);
      expect(flaggedIds).toEqual(
        expect.arrayContaining(["tp-jpy-100x", "tp-neg-100x", "tp-peer-100x"]),
      );
      expect(flaggedIds).not.toContain("tp-1");
      expect(flaggedIds).not.toContain("tp-peer-1");
    } finally {
      sqlite.close();
    }
  });
});
