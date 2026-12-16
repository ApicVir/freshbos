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
