import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  categorizeTransaction,
  configureBankingEnv,
  connectSimpleFin,
  extractInclusiveTax,
  getExpenseCategorizerStats,
  parseAndImportBankStatement,
  runExpenseCategorizer,
  syncBankConnection,
} from "./banking-service";

let sqlite: Database.Database;
let db: DatabaseClient;

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  configureBankingEnv({});
});

function seedSettings(raw: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  sqlite
    .prepare(
      `INSERT INTO business_settings (business_source_id, company_name, base_currency, country, tax_name, default_tax_rate, raw_json)
       VALUES (@id, @name, @currency, @country, @taxName, @taxRate, @raw)`,
    )
    .run({ id: "b1", name: "Acme Inc.", currency: "EUR", country: "DE", taxName: "VAT", taxRate: "20", ...extra, raw: JSON.stringify(raw) });
}

describe("extractInclusiveTax", () => {
  it("back-calculates included tax in minor units", () => {
    expect(extractInclusiveTax(113, 13)).toBe(13);
    expect(extractInclusiveTax("120.00", 20)).toBe(20);
    expect(extractInclusiveTax(50, 0)).toBe(0);
  });
});

describe("categorizer", () => {
  it("works on an empty database without inventing categories or tax", () => {
    const result = categorizeTransaction(db, { merchant: "GITHUB", amount: 10 });
    expect(result).toMatchObject({ categorySourceId: "", taxRate1: 0, taxAmount1: 0, taxName1: "" });
    const stats = getExpenseCategorizerStats(db);
    expect(stats.extractTax).toBe(false);
    expect(JSON.stringify(stats)).not.toMatch(/hst|ontario|cibc/i);
  });

  it("resolves keyword hints against the user's own category names", () => {
    sqlite.prepare("INSERT INTO expense_categories (source_id, category, raw_json) VALUES ('c9', 'Software', '{}')").run();
    expect(categorizeTransaction(db, { merchant: "GITHUB.COM SUBSCRIPTION", amount: 10 })).toMatchObject({
      categorySourceId: "c9",
      categoryName: "Software",
    });
  });

  it("only extracts tax when the user enabled it", () => {
    seedSettings();
    expect(categorizeTransaction(db, { merchant: "Shop", amount: 120 }).taxAmount1).toBe(0);
    sqlite.prepare("DELETE FROM business_settings").run();
    seedSettings({ banking: { extractInclusiveTax: true } });
    expect(categorizeTransaction(db, { merchant: "Shop", amount: 120 })).toMatchObject({
      taxName1: "VAT",
      taxRate1: 20,
      taxAmount1: 20,
    });
  });

  it("reads the toggle where Settings saves it (raw_json.settings.banking)", () => {
    seedSettings({ settings: { banking: { extractInclusiveTax: true } } });
    expect(categorizeTransaction(db, { merchant: "Shop", amount: 120 }).taxAmount1).toBe(20);
  });
});

describe("statement import", () => {
  it("uses the business currency and a neutral connection", () => {
    seedSettings();
    const result = parseAndImportBankStatement(db, {
      content: "Date,Description,Amount\n2026-01-02,Coffee Shop,4.50\n",
      filename: "statement.csv",
      institutionName: "First Bank",
    });
    expect(result.currencyCode).toBe("EUR");
    expect(result.bankConnectionSourceId).toBe("statement:first-bank:account");
    const conn = sqlite.prepare("SELECT status, institution_name, account_mask FROM bank_connections").get();
    expect(conn).toEqual({ status: "imported", institution_name: "First Bank", account_mask: null });
    const exp = sqlite.prepare("SELECT source_id, currency_code FROM expenses").get() as { source_id: string };
    expect(exp.source_id.startsWith("local-")).toBe(true);
  });

  const ofx = (acct: string, rows: Array<[fitId: string, date: string, amount: string, name: string]>) =>
    `OFXHEADER:100\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>111<ACCTID>${acct}</BANKACCTFROM><BANKTRANLIST>` +
    rows.map(([id, d, a, n]) => `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${d}<TRNAMT>${a}<FITID>${id}<NAME>${n}</STMTTRN>`).join("") +
    `</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

  // Was a bug (critical): bank_transactions.source_id was the bare FITID, which is only unique per
  // account. A second account's statement reusing a FITID was "matched" to the first account's
  // expense, the insert hit onConflictDoNothing, and the summary still counted it as imported.
  it("keeps FITIDs per account: another account's statement may reuse them", () => {
    seedSettings();
    const first = parseAndImportBankStatement(db, {
      content: ofx("1111", [["QA0001", "20261210", "-4.50", "ACME COFFEE"], ["QA0002", "20261211", "-12.00", "PAPER CO"]]),
      filename: "a.ofx",
      bankConnectionSourceId: "conn-a",
    });
    expect(first.importedTransactionsCount).toBe(2);

    const second = parseAndImportBankStatement(db, {
      content: ofx("2222", [["QA0001", "20261214", "-880.00", "NORTHSTAR OFFICE RENTALS"]]),
      filename: "b.ofx",
      bankConnectionSourceId: "conn-b",
    });
    expect(second.importedTransactionsCount).toBe(1);
    expect(second.createdExpensesCount).toBe(1);
    const rows = sqlite
      .prepare("SELECT bank_connection_source_id AS conn, amount, matched_expense_source_id AS exp FROM bank_transactions ORDER BY id")
      .all() as Array<{ conn: string; amount: string; exp: string | null }>;
    expect(rows.map((r) => [r.conn, r.amount])).toEqual([
      ["conn-a", "4.50"],
      ["conn-a", "12.00"],
      ["conn-b", "880.00"],
    ]);
    const rental = sqlite.prepare("SELECT vendor, amount FROM expenses WHERE source_id = ?").get(rows[2].exp) as { amount: string };
    expect(rental.amount).toBe("880.00");
    expect(sqlite.prepare("SELECT count(*) AS n FROM expenses").get()).toEqual({ n: 3 });

    // Re-importing either statement adds nothing and says so (it was "4 new, 1 duplicate" before).
    const again = parseAndImportBankStatement(db, {
      content: ofx("1111", [["QA0001", "20261210", "-4.50", "ACME COFFEE"], ["QA0002", "20261211", "-12.00", "PAPER CO"]]),
      filename: "a.ofx",
      bankConnectionSourceId: "conn-a",
    });
    expect(again).toMatchObject({ importedTransactionsCount: 0, createdExpensesCount: 0, skippedDuplicatesCount: 2 });
    const againB = parseAndImportBankStatement(db, {
      content: ofx("2222", [["QA0001", "20261214", "-880.00", "NORTHSTAR OFFICE RENTALS"]]),
      filename: "b.ofx",
      bankConnectionSourceId: "conn-b",
    });
    expect(againB).toMatchObject({ importedTransactionsCount: 0, skippedDuplicatesCount: 1 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM bank_transactions").get()).toEqual({ n: 3 });
  });

  // Was a bug (minor): the categorizer dry run counted matched transactions whose prediction was
  // "no category" as "unmatched bank transactions that would be categorized", on every run.
  it("the categorizer dry run only counts transactions it still has work for", () => {
    seedSettings();
    parseAndImportBankStatement(db, {
      content: ofx("1111", [["QA0001", "20261210", "-4.50", "ACME COFFEE"], ["QA0002", "20261211", "-12.00", "PAPER CO"]]),
      filename: "a.ofx",
      bankConnectionSourceId: "conn-a",
    });
    expect(runExpenseCategorizer(db, { dryRun: true }).bankTransactionsCategorized).toBe(0);
  });

  it("does not sync a different connection when the requested one is missing", async () => {
    await expect(syncBankConnection(db, "nope")).rejects.toThrow(/not found/);
  });
});

describe("SimpleFIN", () => {
  it("refuses to connect without an encryption key", async () => {
    configureBankingEnv({});
    await expect(connectSimpleFin(db, { accessUrl: "https://u:p@bridge.simplefin.org/simplefin" })).rejects.toThrow(
      /SETTINGS_ENCRYPTION_KEY/,
    );
  });

  it("rejects non-SimpleFIN, internal and plain-http URLs without fetching", async () => {
    configureBankingEnv({ SETTINGS_ENCRYPTION_KEY: "test-key" });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const accessUrl of [
      "http://bridge.simplefin.org/simplefin",
      "https://169.254.169.254/latest",
      "https://localhost:8080/admin",
      "https://evil.example.com/simplefin",
    ]) {
      await expect(connectSimpleFin(db, { accessUrl })).rejects.toThrow();
    }
    const setupToken = Buffer.from("https://127.0.0.1/claim").toString("base64");
    await expect(connectSimpleFin(db, { setupToken })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stores the access URL encrypted and never in raw_json, and hides upstream errors", async () => {
    configureBankingEnv({ SETTINGS_ENCRYPTION_KEY: "test-key" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ accounts: [{ id: "a1", name: "Checking", currency: "USD", balance: "10", transactions: [] }] }), {
          status: 200,
        }),
      ),
    );
    const accessUrl = "https://user:pass@bridge.simplefin.org/simplefin";
    await connectSimpleFin(db, { accessUrl });
    const conn = sqlite.prepare("SELECT raw_json FROM bank_connections").get() as { raw_json: string };
    expect(conn.raw_json).not.toContain("pass");
    const cred = sqlite.prepare("SELECT encryption, payload FROM bank_connection_credentials").get() as {
      encryption: string;
      payload: string;
    };
    expect(cred.encryption).toBe("aes-256-gcm");
    expect(cred.payload).not.toContain("pass");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("internal secret detail", { status: 500 })));
    const err = await syncBankConnection(db, "simplefin-a1").catch((e: Error) => e);
    expect(String(err)).toMatch(/HTTP 500/);
    expect(String(err)).not.toContain("internal secret detail");
    errorSpy.mockRestore();
  });
});

describe("bank dates use the business timezone", () => {
  it("dates a SimpleFIN transaction posted in the evening on the business's local day", async () => {
    // 2026-03-01 23:30 in New York is 2026-03-02 04:30 UTC.
    seedSettings({ settings: { business: { timezone: "America/New_York" } } });
    configureBankingEnv({ SETTINGS_ENCRYPTION_KEY: "test-key" });
    const posted = Date.UTC(2026, 2, 2, 4, 30) / 1000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            accounts: [
              { id: "a1", name: "Checking", currency: "USD", balance: "10", transactions: [{ id: "t1", posted, amount: "-12.00", description: "Coffee" }] },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    await connectSimpleFin(db, { accessUrl: "https://user:pass@bridge.simplefin.org/simplefin" });
    const tx = sqlite.prepare("SELECT date FROM bank_transactions").get() as { date: string };
    expect(tx.date).toBe("2026-03-01");
  });
});
