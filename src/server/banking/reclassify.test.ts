import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import { loadLedgerLines } from "../repositories/ledger";
import { RECONCILED_LOCK_MESSAGE } from "../repositories/reconciliation-lock";
import { deleteTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import {
  completeReconciliation,
  createExpenseForTransaction,
  findMatchCandidates,
  getReconciliation,
  matchBankTransaction,
  matchBankTransactionToSeveral,
  setCleared,
  startReconciliation,
  unmatchBankTransaction,
} from "../services/reconciliation-service";
import { reclassifyBankTransaction } from "./reclassify";
import { recordTransfer } from "./transfers";

let sqlite: Database.Database;
let db: DatabaseClient;
const actor = { userSourceId: "u1", name: "Jane Example" };

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  addAccount("acct-1");
  addAccount("acct-2");
  addCategory("cat-software", "Software");
  addCategory("cat-travel", "Travel");
  addCategory("cat-meals", "Meals");
});

afterEach(() => sqlite.close());

function addAccount(sourceId: string) {
  db.insert(schema.bankConnections)
    .values({
      sourceId,
      institutionName: "Example Bank",
      accountName: sourceId === "acct-1" ? "Operating" : "Savings",
      accountType: "checking",
      currencyCode: "USD",
      status: "manual",
      rawJson: {},
    })
    .run();
}

function addCategory(sourceId: string, category: string) {
  db.insert(schema.expenseCategories)
    .values({ sourceId, category, visibilityState: 0, rawJson: { category } })
    .run();
}

/** Positive amount = money out, negative = money in. */
function addTx(sourceId: string, date: string, amount: string, account = "acct-1") {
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

function getTx(sourceId: string) {
  return db
    .select()
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.sourceId, sourceId))
    .get()!;
}

function expense(sourceId: string) {
  return db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, sourceId)).get()!;
}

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

/** Expenses per category (sub-account), in cents, as the P&L reads them from the ledger. */
function expensesByCategory() {
  const out: Record<string, number> = {};
  for (const l of loadLedgerLines(db, {
    baseCurrency: "USD",
    invoices: [],
    invoiceLines: [],
    payments: [],
  })) {
    if (l.accountType !== "expense") continue;
    const cents = Math.round(l.debitAmount * 100) - Math.round(l.creditAmount * 100);
    out[l.subAccountName] = (out[l.subAccountName] ?? 0) + cents;
  }
  for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
  return out;
}

/** The Cash account's balance in cents: the money side of every expense and bank line. */
function cashBalance() {
  let cents = 0;
  for (const l of loadLedgerLines(db, {
    baseCurrency: "USD",
    invoices: [],
    invoiceLines: [],
    payments: [],
  }))
    if (l.accountName === "Cash")
      cents += Math.round(l.debitAmount * 100) - Math.round(l.creditAmount * 100);
  return cents;
}

/**
 * March in Operating: a $120.00 software charge booked to Software, a $300.00 transfer to Savings
 * and a $50.00 deposit marked as owner's equity, reconciled and finished.
 */
function reconcileMarch() {
  addTx("tx-soft", "2026-03-05", "120.00");
  addTx("tx-move", "2026-03-10", "300.00");
  addTx("tx-move-in", "2026-03-10", "-300.00", "acct-2");
  addTx("tx-in", "2026-03-12", "-50.00");
  createExpenseForTransaction(db, "tx-soft", { categorySourceId: "cat-software" });
  recordTransfer(db, "tx-move", "tx-move-in");
  matchBankTransaction(db, "tx-in", { type: "owner_equity" });
  const id = startReconciliation(
    db,
    {
      bankConnectionSourceId: "acct-1",
      statementStartDate: "2026-03-01",
      statementEndDate: "2026-03-31",
      openingBalance: "1000.00",
      endingBalance: "630.00",
    },
    actor,
  ).reconciliation.sourceId;
  setCleared(db, id, ["tx-soft", "tx-move", "tx-in"], true);
  completeReconciliation(db, id, actor);
  return id;
}

const summaryOf = (id: string) => {
  const { summary } = getReconciliation(db, id);
  return {
    clearedBalance: summary.clearedBalance,
    clearedDeposits: summary.clearedDeposits,
    clearedWithdrawals: summary.clearedWithdrawals,
    difference: summary.difference,
  };
};

describe("reclassifying a reconciled bank line (#1523)", () => {
  it("moves a category to another category, keeping the expense, the bank side and the cleared balance", () => {
    const id = reconcileMarch();
    const before = summaryOf(id);
    const expenseId = getTx("tx-soft").matchedExpenseSourceId!;
    expect(expensesByCategory()).toEqual({ Software: 12_000 });
    const cash = cashBalance();

    const res = reclassifyBankTransaction(db, "tx-soft", {
      type: "category",
      categorySourceId: "cat-travel",
    });
    expect(res.reconciled).toBe(true);
    expect(res.before).toEqual({ type: "category", categorySourceId: "cat-software" });
    expect(res.after).toEqual({ type: "category", categorySourceId: "cat-travel" });
    // The same expense, in its new category: its amount and date stay.
    expect(getTx("tx-soft").matchedExpenseSourceId).toBe(expenseId);
    expect(expense(expenseId)).toMatchObject({
      categorySourceId: "cat-travel",
      amount: "120.00",
      date: "2026-03-05",
    });
    // The P&L moves between categories; the reconciliation doesn't move at all.
    expect(expensesByCategory()).toEqual({ Travel: 12_000 });
    expect(cashBalance()).toBe(cash);
    expect(summaryOf(id)).toEqual(before);
    expect(getReconciliation(db, id).reconciliation.status).toBe("completed");
  });

  it("turns a category into a transfer, and a transfer into a category", () => {
    const id = reconcileMarch();
    const before = summaryOf(id);
    const expenseId = getTx("tx-soft").matchedExpenseSourceId!;

    reclassifyBankTransaction(db, "tx-soft", { type: "transfer" });
    expect(getTx("tx-soft").matchedExpenseSourceId).toBeNull();
    expect(expense(expenseId).visibilityState).toBe(1);
    expect(findMatchCandidates(db, "tx-soft").transaction.match?.type).toBe("transfer");
    expect(expensesByCategory()).toEqual({});

    // The reconciled transfer to Savings becomes a meal: Savings' side is released.
    reclassifyBankTransaction(db, "tx-move", { type: "category", categorySourceId: "cat-meals" });
    expect(expensesByCategory()).toEqual({ Meals: 30_000 });
    expect(getTx("tx-move-in").status).toBe("unmatched");
    expect(summaryOf(id)).toEqual(before);
  });

  it("changes a transfer's other account, and keeps a reconciled other side as it is", () => {
    addAccount("acct-3");
    const id = reconcileMarch();
    addTx("tx-card-in", "2026-03-11", "-300.00", "acct-3");
    reclassifyBankTransaction(db, "tx-move", {
      type: "transfer",
      counterpartSourceId: "tx-card-in",
    });
    expect(findMatchCandidates(db, "tx-move").classification).toEqual({
      type: "transfer",
      counterpartSourceId: "tx-card-in",
    });
    expect(getTx("tx-move-in").status).toBe("unmatched");

    // Savings reconciled too: reclassifying Operating's side leaves Savings' statement alone.
    addTx("tx-back", "2026-03-20", "75.00");
    addTx("tx-back-in", "2026-03-20", "-75.00", "acct-2");
    recordTransfer(db, "tx-back-in", "tx-back");
    const savings = startReconciliation(
      db,
      {
        bankConnectionSourceId: "acct-2",
        statementStartDate: "2026-03-01",
        statementEndDate: "2026-03-31",
        openingBalance: "0.00",
        endingBalance: "75.00",
      },
      actor,
    ).reconciliation.sourceId;
    setCleared(db, savings, ["tx-back-in"], true);
    completeReconciliation(db, savings, actor);
    reclassifyBankTransaction(db, "tx-back", { type: "category", categorySourceId: "cat-meals" });
    expect(findMatchCandidates(db, "tx-back-in").transaction.match?.type).toBe("transfer");
    expect(summaryOf(id).clearedBalance).toBe("630.00");
  });

  it("splits a line across categories when the parts add up, and refuses when they don't", () => {
    const id = reconcileMarch();
    const before = summaryOf(id);
    expectError(
      () =>
        reclassifyBankTransaction(db, "tx-soft", {
          type: "split",
          parts: [
            { categorySourceId: "cat-software", amount: "100.00" },
            { categorySourceId: "cat-travel", amount: "19.99" },
          ],
        }),
      400,
      /add up to 119\.99, the transaction is 120\.00/,
    );
    expect(expensesByCategory()).toEqual({ Software: 12_000 });

    const res = reclassifyBankTransaction(db, "tx-soft", {
      type: "split",
      parts: [
        { categorySourceId: "cat-software", amount: "100.00" },
        { categorySourceId: "cat-travel", amount: "20" },
      ],
    });
    expect(res.after).toEqual({
      type: "split",
      parts: [
        { categorySourceId: "cat-software", amount: "100.00" },
        { categorySourceId: "cat-travel", amount: "20.00" },
      ],
    });
    expect(expensesByCategory()).toEqual({ Software: 10_000, Travel: 2_000 });
    expect(summaryOf(id)).toEqual(before);
    expect(
      getReconciliation(db, id).transactions.find((t) => t.sourceId === "tx-soft"),
    ).toMatchObject({ reconciled: true, reclassifiable: true });

    // An existing split changes, then goes back to one category.
    reclassifyBankTransaction(db, "tx-soft", {
      type: "split",
      parts: [
        { categorySourceId: "cat-meals", amount: "60.00" },
        { categorySourceId: "cat-travel", amount: "60.00" },
      ],
    });
    expect(expensesByCategory()).toEqual({ Meals: 6_000, Travel: 6_000 });
    reclassifyBankTransaction(db, "tx-soft", {
      type: "category",
      categorySourceId: "cat-software",
    });
    expect(expensesByCategory()).toEqual({ Software: 12_000 });
    expect(summaryOf(id)).toEqual(before);
  });

  it("reclassifies money in between owner's equity, a loan and an expense refund category", () => {
    const id = reconcileMarch();
    reclassifyBankTransaction(db, "tx-in", { type: "loan" });
    reclassifyBankTransaction(db, "tx-in", { type: "category", categorySourceId: "cat-travel" });
    expect(expensesByCategory()).toEqual({ Software: 12_000, Travel: -5_000 });
    expectError(
      () =>
        reclassifyBankTransaction(db, "tx-in", {
          type: "split",
          parts: [
            { categorySourceId: "cat-travel", amount: "25.00" },
            { categorySourceId: "cat-meals", amount: "25.00" },
          ],
        }),
      400,
      /money leaving/,
    );
    expect(summaryOf(id).clearedBalance).toBe("630.00");
  });

  it("still refuses the amount, date, deleting, matching and unmatching", () => {
    reconcileMarch();
    const lock = new RegExp(RECONCILED_LOCK_MESSAGE.slice(0, 40));
    // Matching to a record, unmatching and deleting stay locked.
    db.insert(schema.payments)
      .values({
        sourceId: "pay-1",
        amount: "50.00",
        currencyCode: "USD",
        date: "2026-03-12",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    expectError(
      () => matchBankTransaction(db, "tx-in", { type: "payment", sourceId: "pay-1" }),
      409,
      lock,
    );
    db.insert(schema.expenses)
      .values({
        sourceId: "exp-hand",
        vendor: "Acme Supplies",
        amount: "60.00",
        currencyCode: "USD",
        date: "2026-03-05",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    expectError(
      () =>
        matchBankTransactionToSeveral(db, "tx-soft", [
          { type: "expense", sourceId: "exp-hand" },
          { type: "expense", sourceId: "exp-hand-2" },
        ]),
      409,
      lock,
    );
    expectError(() => unmatchBankTransaction(db, "tx-soft"), 409, lock);
    expectError(() => createExpenseForTransaction(db, "tx-move"), 409, lock);
    // The expense made from the line keeps its own lock on amount and date, and deleting it.
    const expenseId = getTx("tx-soft").matchedExpenseSourceId!;
    expectError(() => deleteTypedResource(db, "expenses", expenseId), 409);
  });

  it("refuses to reclassify a line matched to a record, reconciled or not", () => {
    addTx("tx-pay", "2026-03-03", "-50.00");
    db.insert(schema.payments)
      .values({
        sourceId: "pay-2",
        amount: "50.00",
        currencyCode: "USD",
        date: "2026-03-03",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    matchBankTransaction(db, "tx-pay", { type: "payment", sourceId: "pay-2" });
    expectError(() => reclassifyBankTransaction(db, "tx-pay", { type: "loan" }), 409, /Unmatch/);
    const id = startReconciliation(
      db,
      {
        bankConnectionSourceId: "acct-1",
        statementStartDate: "2026-03-01",
        statementEndDate: "2026-03-31",
        openingBalance: "0.00",
        endingBalance: "50.00",
      },
      actor,
    ).reconciliation.sourceId;
    setCleared(db, id, ["tx-pay"], true);
    completeReconciliation(db, id, actor);
    expectError(
      () => reclassifyBankTransaction(db, "tx-pay", { type: "loan" }),
      409,
      /completed bank reconciliation/,
    );
    expect(findMatchCandidates(db, "tx-pay").transaction).toMatchObject({
      reconciled: true,
      reclassifiable: false,
    });
  });

  it("honours the lock date", () => {
    reconcileMarch();
    writeSettingsSection(db, "accounting", { financialLockDate: "2026-03-31" });
    expectError(
      () =>
        reclassifyBankTransaction(db, "tx-soft", {
          type: "category",
          categorySourceId: "cat-travel",
        }),
      409,
      /books are locked/,
    );
    expectError(
      () => reclassifyBankTransaction(db, "tx-move", { type: "owner_equity" }),
      409,
      /books are locked/,
    );
    expect(expensesByCategory()).toEqual({ Software: 12_000 });
  });

  it("marks through the match endpoint follow the same rules", () => {
    const id = reconcileMarch();
    // A reconciled owner's equity deposit can become a loan, and a category a transfer.
    matchBankTransaction(db, "tx-in", { type: "loan" });
    const res = matchBankTransaction(db, "tx-soft", { type: "transfer" });
    expect(res.deletedExpenseSourceId).toBeTruthy();
    expect(summaryOf(id).clearedBalance).toBe("630.00");
  });
});
