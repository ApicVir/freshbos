// A deposit matched to several records with what's left booked as a transfer, owner's equity or a
// loan (#1563): a cheque from another of your own accounts deposited with client cheques.
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import { loadLedgerLines } from "../repositories/ledger";
import { deleteTypedResource, updateTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import {
  findMatchCandidates,
  matchBankTransaction,
  matchBankTransactionToSeveral,
  transactionMatch,
  unmatchBankTransaction,
} from "./reconciliation-service";

let sqlite: Database.Database;
let db: DatabaseClient;

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  addAccount("checking", "Operating");
  addAccount("savings", "Savings");
  addPayment("pay-1", "2026-03-01", "1000.00");
  addPayment("pay-2", "2026-03-02", "300.00");
  // One trip to the bank: two client cheques and a $200 cheque from the savings account.
  addTx("deposit", "2026-03-03", "-1500.00", "checking");
});

afterEach(() => sqlite.close());

function addAccount(sourceId: string, accountName: string) {
  db.insert(schema.bankConnections)
    .values({
      sourceId,
      institutionName: "Example Bank",
      accountName,
      accountType: "checking",
      currencyCode: "USD",
      status: "manual",
      rawJson: {},
    })
    .run();
}

/** Positive amount = money out, negative = money in. */
function addTx(sourceId: string, date: string, amount: string, account: string) {
  db.insert(schema.bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId: account,
      date,
      merchant: `Merchant ${sourceId}`,
      description: "",
      amount,
      currencyCode: "USD",
      status: "unmatched",
      rawJson: {},
    })
    .run();
}

function addPayment(sourceId: string, date: string, amount: string) {
  db.insert(schema.payments)
    .values({ sourceId, amount, currencyCode: "USD", date, visibilityState: 0, rawJson: {} })
    .run();
}

const records = [
  { type: "payment" as const, sourceId: "pay-1" },
  { type: "payment" as const, sourceId: "pay-2" },
];

function tx(sourceId: string) {
  return db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.sourceId, sourceId))
    .get()!;
}
const matchOf = (sourceId: string) => transactionMatch(db, tx(sourceId));

function expectError(fn: () => unknown, status: number, message?: RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, "expected an error").toBeTruthy();
  expect((caught as { status?: number }).status).toBe(status);
  if (message) expect((caught as Error).message).toMatch(message);
}

function bankLines() {
  return loadLedgerLines(db, {
    baseCurrency: "USD",
    invoices: [],
    invoiceLines: [],
    payments: [],
  }).filter((l) => l.detailType === "bank-transaction");
}

function balanced(lines: ReturnType<typeof bankLines>) {
  const debits = lines.reduce((s, l) => s + Math.round(l.debitAmount * 100), 0);
  const credits = lines.reduce((s, l) => s + Math.round(l.creditAmount * 100), 0);
  expect(debits).toBe(credits);
}

describe("matching several records with what's left as a transfer", () => {
  it("links the other account's equal and opposite line, and unmatching releases both", () => {
    addTx("savings-out", "2026-03-02", "200.00", "savings");
    const options = findMatchCandidates(db, "deposit", { several: true }).remainderOptions!;
    expect(options.accounts).toEqual([{ sourceId: "savings", label: "Savings · Example Bank" }]);
    expect(options.transfers.map((t) => t.sourceId)).toEqual(["savings-out"]);

    matchBankTransactionToSeveral(db, "deposit", records, [], {
      type: "transfer",
      counterpartSourceId: "savings-out",
    });
    expect(matchOf("deposit")).toMatchObject({
      type: "multiple",
      label: "2 records + Transfer from Savings · Example Bank",
      remainder: {
        type: "transfer",
        amount: "-200.00",
        accountSourceId: "savings",
        counterpartSourceId: "savings-out",
      },
    });
    expect(tx("deposit").status).toBe("matched");
    expect(matchOf("savings-out")).toMatchObject({
      type: "transfer",
      label: "Transfer to Operating · Example Bank",
    });
    // A transfer moves cash to cash: nothing posts.
    expect(bankLines()).toEqual([]);

    const result = unmatchBankTransaction(db, "deposit");
    expect(result.counterpartSourceId).toBe("savings-out");
    expect(matchOf("deposit")).toBeNull();
    expect(matchOf("savings-out")).toBeNull();
    expect(tx("savings-out").status).toBe("unmatched");
    expect(db.select().from(schema.bankTransactionMatchRecords).all()).toEqual([]);
  });

  it("books a transfer from an account without its line, and refuses a wrong other side", () => {
    addTx("savings-wrong", "2026-03-02", "150.00", "savings");
    addTx("checking-other", "2026-03-02", "200.00", "checking");
    expectError(
      () => matchBankTransactionToSeveral(db, "deposit", records, [], { type: "transfer" }),
      400,
      /Choose the account/,
    );
    expectError(
      () =>
        matchBankTransactionToSeveral(db, "deposit", records, [], {
          type: "transfer",
          accountSourceId: "checking",
        }),
      400,
      /two different accounts/,
    );
    expectError(
      () =>
        matchBankTransactionToSeveral(db, "deposit", records, [], {
          type: "transfer",
          counterpartSourceId: "savings-wrong",
        }),
      400,
      /must be 200.00 out of that account/,
    );
    matchBankTransactionToSeveral(db, "deposit", records, [], {
      type: "transfer",
      accountSourceId: "savings",
    });
    expect(matchOf("deposit")?.remainder).toMatchObject({
      type: "transfer",
      accountSourceId: "savings",
      counterpartSourceId: null,
    });
  });

  it("unmatching the other side keeps the deposit's records and its transfer", () => {
    addTx("savings-out", "2026-03-02", "200.00", "savings");
    matchBankTransactionToSeveral(db, "deposit", records, [], {
      type: "transfer",
      counterpartSourceId: "savings-out",
    });
    const result = unmatchBankTransaction(db, "savings-out");
    expect(result.counterpartSourceId).toBeNull();
    expect(matchOf("savings-out")).toBeNull();
    expect(matchOf("deposit")).toMatchObject({
      type: "multiple",
      records: [{ sourceId: "pay-1" }, { sourceId: "pay-2" }],
      remainder: { type: "transfer", counterpartSourceId: null },
    });
  });

  it("refuses an other side that's already matched", () => {
    addTx("savings-out", "2026-03-02", "200.00", "savings");
    matchBankTransaction(db, "savings-out", { type: "owner_equity" });
    expectError(
      () =>
        matchBankTransactionToSeveral(db, "deposit", records, [], {
          type: "transfer",
          counterpartSourceId: "savings-out",
        }),
      409,
      /already matched/,
    );
  });

  it("a deleted record unmatches the deposit and releases the other side", () => {
    addTx("savings-out", "2026-03-02", "200.00", "savings");
    matchBankTransactionToSeveral(db, "deposit", records, [], {
      type: "transfer",
      counterpartSourceId: "savings-out",
    });
    deleteTypedResource(db, "payments", "pay-2");
    expect(matchOf("deposit")).toBeNull();
    expect(matchOf("savings-out")).toBeNull();
    expect(tx("savings-out").status).toBe("unmatched");
  });
});

describe("matching several records with what's left as owner's equity or a loan", () => {
  it("restoring a deleted record matches the records and what's left again", () => {
    matchBankTransactionToSeveral(db, "deposit", records, [], { type: "owner_equity" });
    deleteTypedResource(db, "payments", "pay-2");
    expect(matchOf("deposit")).toBeNull();
    expect(bankLines()).toEqual([]);
    updateTypedResource(db, "payments", "pay-2", { visibilityState: 0 });
    expect(matchOf("deposit")).toMatchObject({
      label: "2 records + Owner's equity",
      remainder: { type: "owner_equity", amount: "-200.00" },
    });
  });

  it("posts only what's left, balanced, and unmatching removes it", () => {
    matchBankTransactionToSeveral(db, "deposit", records, [], { type: "owner_equity" });
    expect(matchOf("deposit")?.label).toBe("2 records + Owner's equity");
    const lines = bankLines();
    const by = (name: string) =>
      lines.filter((l) => l.accountName === name).map((l) => [l.debitAmount, l.creditAmount]);
    expect(by("Cash")).toEqual([[200, 0]]);
    expect(by("Owner's Equity")).toEqual([[0, 200]]);
    balanced(lines);

    unmatchBankTransaction(db, "deposit");
    expect(bankLines()).toEqual([]);
  });

  it("takes one record and a loan, and money out too", () => {
    addPayment("pay-3", "2026-03-04", "50.00");
    addTx("withdrawal", "2026-03-05", "30.00", "checking");
    // $50 came in for a client, $80 went to repay a loan: $30 out.
    matchBankTransactionToSeveral(db, "withdrawal", [{ type: "payment", sourceId: "pay-3" }], [], {
      type: "loan",
    });
    expect(matchOf("withdrawal")).toMatchObject({
      label: "1 record + Loan",
      remainder: { type: "loan", amount: "80.00" },
    });
    const lines = bankLines();
    expect(lines.filter((l) => l.accountName === "Loans Payable")).toMatchObject([
      { debitAmount: 80, creditAmount: 0 },
    ]);
    balanced(lines);
  });

  it("refuses a remainder when the records already add up, and one record without one", () => {
    addPayment("pay-4", "2026-03-03", "200.00");
    const all = [...records, { type: "payment" as const, sourceId: "pay-4" }];
    expectError(
      () => matchBankTransactionToSeveral(db, "deposit", all, [], { type: "owner_equity" }),
      400,
      /nothing left/,
    );
    expectError(
      () => matchBankTransactionToSeveral(db, "deposit", [records[0]!]),
      400,
      /at least two records/,
    );
    expectError(() => matchBankTransactionToSeveral(db, "deposit", records), 400, /add up to/);
  });

  it("respects the lock date", () => {
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-03-31" });
    expectError(
      () => matchBankTransactionToSeveral(db, "deposit", records, [], { type: "owner_equity" }),
      409,
      /locked/i,
    );
    expect(matchOf("deposit")).toBeNull();
    writeSettingsSection(db, "accounting", { financialLockDate: "" });
    matchBankTransactionToSeveral(db, "deposit", records, [], { type: "owner_equity" });
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-03-31" });
    // Its posting is in the locked period: it can't be removed.
    expectError(() => unmatchBankTransaction(db, "deposit"), 409, /locked/i);
    expect(matchOf("deposit")?.remainder?.type).toBe("owner_equity");
  });
});
