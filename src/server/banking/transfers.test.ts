import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import { transactionMatch } from "../services/reconciliation-service";
import { recordTransfer, suggestTransfers, unmatchWithTransferPair } from "./transfers";

let sqlite: Database.Database;
let db: DatabaseClient;

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  for (const [id, name, mask] of [
    ["chk", "Checking", "1111"],
    ["sav", "Savings", "2222"],
    ["card", "Business Card", "3333"],
  ])
    db.insert(schema.bankConnections)
      .values({
        sourceId: id,
        institutionName: "Example Bank",
        accountName: name,
        accountMask: mask,
        currencyCode: "USD",
        status: "manual",
        rawJson: {},
      })
      .run();
});

afterEach(() => sqlite.close());

/** Positive = money out of the account, negative = money in. */
function addTx(sourceId: string, account: string, date: string, amount: string, currency = "USD") {
  db.insert(schema.bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId: account,
      date,
      description: `Line ${sourceId}`,
      merchant: `Line ${sourceId}`,
      amount,
      currencyCode: currency,
      status: "unmatched",
      rawJson: {},
    })
    .run();
}

const pairsOf = () =>
  suggestTransfers(db)
    .map((s) => `${s.transactionSourceId}>${s.counterpartSourceId}:${s.direction}`)
    .sort();

describe("transfer suggestions (#287)", () => {
  it("pairs equal and opposite amounts in other accounts a few days apart", () => {
    addTx("out-1", "chk", "2026-12-01", "500.00"); // checking → savings
    addTx("in-1", "sav", "2026-12-02", "-500.00");
    addTx("cardpay", "chk", "2026-12-05", "120.00"); // checking pays the card
    addTx("cardrecv", "card", "2026-12-08", "-120.00");
    addTx("far", "sav", "2026-12-20", "-120.00"); // too late to be the card payment
    addTx("same-acct", "chk", "2026-12-01", "-500.00"); // same account: not a transfer
    addTx("eur", "sav", "2026-12-05", "-120.00", "EUR"); // another currency
    const s = suggestTransfers(db);
    expect(pairsOf()).toEqual([
      "cardpay>cardrecv:to",
      "cardrecv>cardpay:from",
      "in-1>out-1:from",
      "out-1>in-1:to",
    ]);
    expect(s.find((x) => x.transactionSourceId === "out-1")).toMatchObject({
      counterpartAccount: "Savings · Example Bank •••• 2222",
      counterpartConnectionSourceId: "sav",
    });
  });

  it("pairs each transaction once, closest date first", () => {
    addTx("out", "chk", "2026-12-10", "75.00");
    addTx("near", "sav", "2026-12-11", "-75.00");
    addTx("further", "card", "2026-12-13", "-75.00");
    expect(pairsOf()).toEqual(["near>out:from", "out>near:to"]);
  });

  it("records both sides with one click, names the other account, and unmatches both", () => {
    addTx("out-1", "chk", "2026-12-01", "500.00");
    addTx("in-1", "sav", "2026-12-02", "-500.00");
    recordTransfer(db, "out-1", "in-1");
    const match = (id: string) =>
      transactionMatch(
        db,
        db
          .select()
          .from(schema.bankTransactions)
          .all()
          .find((t) => t.sourceId === id)!,
      );
    expect(match("out-1")).toMatchObject({
      type: "transfer",
      label: "Transfer to Savings · Example Bank",
    });
    expect(match("in-1")).toMatchObject({
      type: "transfer",
      label: "Transfer from Checking · Example Bank",
    });
    expect(suggestTransfers(db)).toEqual([]);

    const res = unmatchWithTransferPair(db, "in-1");
    expect(res.counterpartSourceId).toBe("out-1");
    expect(match("out-1")).toBeNull();
    expect(match("in-1")).toBeNull();
    expect(pairsOf()).toHaveLength(2);
  });

  it("refuses sides that don't add up, share an account or differ in currency", () => {
    addTx("a", "chk", "2026-12-01", "50.00");
    addTx("b", "sav", "2026-12-01", "-49.99");
    addTx("c", "chk", "2026-12-01", "-50.00");
    addTx("d", "sav", "2026-12-01", "-50.00", "EUR");
    expect(() => recordTransfer(db, "a", "b")).toThrow(/equal and opposite/);
    expect(() => recordTransfer(db, "a", "c")).toThrow(/different accounts/);
    expect(() => recordTransfer(db, "a", "d")).toThrow(/EUR/);
    expect(() => recordTransfer(db, "a", "missing")).toThrow(/not found/);
  });
});
