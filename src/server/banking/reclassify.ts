/**
 * Reclassify a bank line (#1523): change the category it was booked to, split it across categories,
 * or turn it into a transfer, owner's equity or a loan, or back, without touching what a completed
 * reconciliation depends on. The line's amount, date, currency and account stay as they are, so the
 * cleared balance doesn't move; only where the money goes in the books does.
 *
 * Works on a line that is unmatched or classified (isReclassifiable), reconciled or not. A line
 * matched to a record (a user's expense, a payment, other income, a bill payment, a tax payment)
 * is refused: in a completed reconciliation with the reconciliation lock, otherwise with "unmatch it
 * first". The Lock Date applies as to any other change on the line's date.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankConnections, bankTransactions, expenseCategories, expenses } from "../../db/schema";
import { formatMinor, moneyDecimals, parseMinor } from "../../shared/money";
import { UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import { saveMultipleMatch } from "../repositories/bank-match-records";
import { assertDateUnlocked, assertTransactionUnlocked } from "../repositories/lock-date";
import { isBankTransactionLocked, reconciledLockError } from "../repositories/reconciliation-lock";
import { inTransaction, updateTypedResource } from "../repositories/resources";
import { getBusinessProfile } from "../settings-store";
import { createExpenseFromBankTx, uncategorizedCategoryId } from "../services/banking-service";
import {
  currentClassification,
  describeTransaction,
  dropCurrentMatch,
  getTransaction,
  isAutoCreatedExpense,
  isReclassifiable,
  matchBankTransaction,
  transactionMatch,
} from "../services/reconciliation-service";
import type { BankTransactionRow, Classification } from "../services/reconciliation-service";
import { recordTransfer } from "./transfers";

/** The most parts a split may have. */
export const MAX_SPLIT_PARTS = 50;

export type ReclassifyInput =
  | { type: "category"; categorySourceId?: string | null }
  | {
      type: "split";
      parts: Array<{ categorySourceId?: string | null; amount: string | number }>;
    }
  | { type: "transfer"; counterpartSourceId?: string | null }
  | { type: "owner_equity" }
  | { type: "loan" };

function fail(status: 400 | 404 | 409, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function assertCategory(db: DatabaseClient, categorySourceId: string | null) {
  if (!categorySourceId) return;
  const found = db
    .select({ id: expenseCategories.sourceId })
    .from(expenseCategories)
    .where(eq(expenseCategories.sourceId, categorySourceId))
    .get();
  if (!found) throw fail(404, "Expense category not found");
}

function categoryName(db: DatabaseClient, categorySourceId: string | null) {
  if (!categorySourceId) return UNCATEGORIZED_LABEL;
  return (
    db
      .select({ name: expenseCategories.category })
      .from(expenseCategories)
      .where(eq(expenseCategories.sourceId, categorySourceId))
      .get()?.name ?? UNCATEGORIZED_LABEL
  );
}

/** A new expense for (part of) the line, as Create expense makes one, in the chosen category. */
function newExpense(
  db: DatabaseClient,
  tx: BankTransactionRow,
  currency: string,
  categorySourceId: string | null,
  amountMinor: number,
) {
  const conn = tx.bankConnectionSourceId
    ? db
        .select()
        .from(bankConnections)
        .where(eq(bankConnections.sourceId, tx.bankConnectionSourceId))
        .get()
    : undefined;
  const decimals = moneyDecimals(currency);
  return createExpenseFromBankTx(db, {
    txSourceId: tx.sourceId,
    date: (tx.date ?? "").slice(0, 10),
    merchant: tx.merchant || tx.description || "",
    description: tx.description || tx.merchant || "",
    amount: Number(formatMinor(amountMinor, decimals)),
    currencyCode: currency,
    bankName: conn?.institutionName ?? null,
    accountName: conn?.accountName ?? null,
    categorization: {
      categorySourceId: categorySourceId ?? "",
      categoryName: categoryName(db, categorySourceId),
      taxName1: "",
      taxRate1: 0,
      taxAmount1: 0,
      confidence: 1,
      matchedRule: "manual",
    },
  });
}

/**
 * Removes the line's current classification, leaving it unmatched: the expense made from it, or the
 * expenses of its split, are deleted; a transfer is released (a reconciled other side keeps its own).
 */
function clearClassification(db: DatabaseClient, tx: BankTransactionRow) {
  const parts =
    currentClassification(db, tx)?.type === "split"
      ? (transactionMatch(db, tx)?.records ?? []).map((r) => r.sourceId)
      : [];
  dropCurrentMatch(db, tx, [], true);
  for (const id of parts) {
    if (!isAutoCreatedExpense(db, id, tx.sourceId)) continue;
    assertTransactionUnlocked(db, "expenses", id);
    db.update(expenses)
      .set({ visibilityState: 1, updatedAt: new Date().toISOString() })
      .where(eq(expenses.sourceId, id))
      .run();
  }
  db.update(bankTransactions)
    .set({ matchedExpenseSourceId: null, status: "unmatched" })
    .where(eq(bankTransactions.sourceId, tx.sourceId))
    .run();
}

/** The split's parts in minor units; refused unless they add up to the line exactly. */
function splitParts(
  parts: Array<{ categorySourceId?: string | null; amount: string | number }>,
  totalMinor: number,
  decimals: number,
) {
  if (parts.length < 2) throw fail(400, "A split needs at least two parts");
  if (parts.length > MAX_SPLIT_PARTS)
    throw fail(400, `A split can have at most ${MAX_SPLIT_PARTS} parts`);
  let sum = 0;
  const out = parts.map((p) => {
    const minor = parseMinor(String(p.amount), decimals);
    if (!Number.isSafeInteger(minor) || minor <= 0)
      throw fail(400, "Each part of a split needs an amount above zero");
    sum += minor;
    return { categorySourceId: p.categorySourceId?.trim() || null, minor };
  });
  if (sum !== totalMinor)
    throw fail(
      400,
      `The parts add up to ${formatMinor(sum, decimals)}, the transaction is ${formatMinor(totalMinor, decimals)}`,
    );
  return out;
}

/**
 * Reclassifies a bank line. Returns the line as Reconcile describes it, with what it was and is now
 * (for the activity log).
 */
export function reclassifyBankTransaction(
  db: DatabaseClient,
  txSourceId: string,
  input: ReclassifyInput,
) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    const locked = isBankTransactionLocked(db, tx.sourceId);
    const before = currentClassification(db, tx);
    if (transactionMatch(db, tx) && !isReclassifiable(db, tx))
      throw locked
        ? reconciledLockError()
        : fail(409, "This transaction is matched to a record. Unmatch it first.");
    // Lock Date: the line's postings (its expense, mark or transfer) are on its date.
    assertTransactionUnlocked(db, "bankTransactions", tx.sourceId);
    assertDateUnlocked(db, tx.date, "bank transaction");
    const currency = (tx.currencyCode || getBusinessProfile(db).currency).toUpperCase();
    const decimals = moneyDecimals(currency);
    const txMinor = parseMinor(tx.amount, decimals);
    if (!txMinor) throw fail(400, "A transaction of zero has nothing to classify");
    const moneyOut = txMinor > 0;

    switch (input.type) {
      case "owner_equity":
      case "loan":
        clearClassification(db, tx);
        matchBankTransaction(db, tx.sourceId, { type: input.type });
        break;
      case "transfer": {
        const counterpart = input.counterpartSourceId?.trim() || null;
        clearClassification(db, tx);
        if (counterpart) recordTransfer(db, tx.sourceId, counterpart);
        else matchBankTransaction(db, tx.sourceId, { type: "transfer" });
        break;
      }
      case "category": {
        const categorySourceId = input.categorySourceId?.trim() || null;
        assertCategory(db, categorySourceId);
        if (!moneyOut) {
          // Money back: an expense refund lowers the category (FreshBooks asks for one).
          clearClassification(db, tx);
          matchBankTransaction(db, tx.sourceId, { type: "expense_refund", categorySourceId });
          break;
        }
        if (before?.type === "category" && tx.matchedExpenseSourceId) {
          // The expense made from the line keeps its receipt, notes and tax; only the category moves.
          updateTypedResource(db, "expenses", tx.matchedExpenseSourceId, {
            categorySourceId: categorySourceId ?? uncategorizedCategoryId(db),
          });
          break;
        }
        clearClassification(db, tx);
        const expenseSourceId = newExpense(db, tx, currency, categorySourceId, txMinor);
        db.update(bankTransactions)
          .set({ matchedExpenseSourceId: expenseSourceId, status: "imported" })
          .where(eq(bankTransactions.sourceId, tx.sourceId))
          .run();
        break;
      }
      case "split": {
        if (!moneyOut)
          throw fail(400, "Only money leaving the account can be split across expense categories");
        const parts = splitParts(input.parts, txMinor, decimals);
        for (const p of parts) assertCategory(db, p.categorySourceId);
        clearClassification(db, tx);
        const ids = parts.map((p) => newExpense(db, tx, currency, p.categorySourceId, p.minor));
        saveMultipleMatch(
          db,
          tx.sourceId,
          ids.map((sourceId) => ({ type: "expense", sourceId })),
        );
        db.update(bankTransactions)
          .set({ matchedExpenseSourceId: null, status: "matched" })
          .where(eq(bankTransactions.sourceId, tx.sourceId))
          .run();
        break;
      }
      default:
        throw fail(400, "Unknown classification");
    }
    const after = getTransaction(db, tx.sourceId);
    return {
      before,
      after: currentClassification(db, after),
      reconciled: locked,
      transaction: describeTransaction(db, after),
    };
  });
}

export type { Classification };
