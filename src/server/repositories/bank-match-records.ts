/**
 * The records a bank transaction is matched to. Most are matched to one, named on the
 * `bank_transaction_matches` row (or `matched_expense_source_id` for an expense). One deposit can also
 * stand for several records, as in FreshBooks: a Stripe payout is payments less their fees, and one
 * trip to the bank is several cheques. Such a row has the type MULTIPLE_MATCH, and its records are in
 * `bank_transaction_match_records`: each record once, removed with the row (a foreign key).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankReconciliationItems,
  bankReconciliations,
  bankTransactionMatches,
  bankTransactionMatchRecords,
  bankTransactions,
} from "../../db/schema";
import { isRecord } from "../app-helpers";
import { assertTransactionUnlocked } from "./lock-date";

/** The `match_type` of a bank transaction matched to several records. */
export const MULTIPLE_MATCH = "multiple";

/** One of the records of a MULTIPLE_MATCH: a record match type and the record's id. */
export type MatchedRecord = { type: string; sourceId: string };

/** Ways to book what's left of a deposit after its records (#1563). */
export const REMAINDER_TYPES = ["transfer", "owner_equity", "loan"] as const;
export type RemainderType = (typeof REMAINDER_TYPES)[number];

/**
 * What's left of a transaction matched to several records when they don't add up to it (#1563):
 * a cheque from another of your accounts deposited with client cheques, money the owner put in, a
 * loan. `amount` is signed as the bank line's (positive is money out). A transfer names the other
 * account and, when linked, the other side's bank transaction.
 */
export type MatchRemainder = {
  type: RemainderType;
  amount: string;
  accountSourceId: string | null;
  counterpartSourceId: string | null;
};

/** A match that went with a deleted record: all of its records and bank transactions. */
export type DeletedGroup = {
  records: MatchedRecord[];
  lines: string[];
  remainder?: MatchRemainder;
};

/** The remainder of a transaction's match to several records, if it has one. */
export function matchRemainder(db: DatabaseClient, txSourceId: string): MatchRemainder | null {
  const row = db
    .select({
      matchType: bankTransactionMatches.matchType,
      type: bankTransactionMatches.remainderType,
      amount: bankTransactionMatches.remainderAmount,
      accountSourceId: bankTransactionMatches.remainderAccountSourceId,
      counterpartSourceId: bankTransactionMatches.remainderSourceId,
    })
    .from(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, txSourceId))
    .get();
  if (row?.matchType !== MULTIPLE_MATCH || !row.type || !row.amount) return null;
  if (!(REMAINDER_TYPES as readonly string[]).includes(row.type)) return null;
  return {
    type: row.type as RemainderType,
    amount: row.amount,
    accountSourceId: row.accountSourceId ?? null,
    counterpartSourceId: row.counterpartSourceId ?? null,
  };
}

/**
 * The other side of a remainder transfer, while it is still marked as a transfer pointing back at
 * the deposit. Null for any other remainder, or a link the other side no longer keeps.
 */
export function remainderCounterpart(db: DatabaseClient, txSourceId: string): string | null {
  const other = matchRemainder(db, txSourceId)?.counterpartSourceId;
  if (!other) return null;
  const row = db
    .select({ type: bankTransactionMatches.matchType, back: bankTransactionMatches.matchSourceId })
    .from(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, other))
    .get();
  return row?.type === "transfer" && row.back === txSourceId ? other : null;
}

/** Whether a bank line was cleared in a completed reconciliation (as reconciliation-lock.ts). */
function inCompletedReconciliation(db: DatabaseClient, txSourceId: string): boolean {
  return Boolean(
    db
      .select({ id: bankReconciliations.sourceId })
      .from(bankReconciliationItems)
      .innerJoin(
        bankReconciliations,
        eq(bankReconciliations.sourceId, bankReconciliationItems.reconciliationSourceId),
      )
      .where(
        and(
          eq(bankReconciliationItems.bankTransactionSourceId, txSourceId),
          eq(bankReconciliations.status, "completed"),
        ),
      )
      .get(),
  );
}

/**
 * Releases the other side of a remainder transfer when the deposit's match goes (a record of it was
 * edited or deleted). One in a completed reconciliation keeps its transfer, as a one-way link kept
 * for a closed period, so that statement stays as it was counted. Returns the released line's id.
 */
export function releaseRemainderCounterpart(db: DatabaseClient, txSourceId: string): string | null {
  const other = remainderCounterpart(db, txSourceId);
  if (!other || inCompletedReconciliation(db, other)) return null;
  assertTransactionUnlocked(db, "bankTransactions", other);
  db.delete(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, other))
    .run();
  db.update(bankTransactions)
    .set({ status: "unmatched" })
    .where(eq(bankTransactions.sourceId, other))
    .run();
  return other;
}

/** The records of a transaction matched to several, in the order they were chosen. */
export function matchedRecords(db: DatabaseClient, txSourceId: string): MatchedRecord[] {
  return db
    .select({
      type: bankTransactionMatchRecords.matchType,
      sourceId: bankTransactionMatchRecords.matchSourceId,
    })
    .from(bankTransactionMatchRecords)
    .where(eq(bankTransactionMatchRecords.bankTransactionSourceId, txSourceId))
    .orderBy(asc(sql`rowid`))
    .all();
}

/** Records of `type` that are one of several matched to a bank transaction. */
export function multipleMatchIds(db: DatabaseClient, type: string): string[] {
  return db
    .select({ id: bankTransactionMatchRecords.matchSourceId })
    .from(bankTransactionMatchRecords)
    .where(eq(bankTransactionMatchRecords.matchType, type))
    .all()
    .map((r) => r.id);
}

/** The bank transactions a record is matched to, on its own or with others. */
export function transactionsMatchedTo(db: DatabaseClient, type: string, sourceId: string) {
  const alone =
    type === "expense"
      ? db
          .select({ id: bankTransactions.sourceId })
          .from(bankTransactions)
          .where(eq(bankTransactions.matchedExpenseSourceId, sourceId))
          .all()
      : db
          .select({ id: bankTransactionMatches.bankTransactionSourceId })
          .from(bankTransactionMatches)
          .where(
            and(
              eq(bankTransactionMatches.matchType, type),
              eq(bankTransactionMatches.matchSourceId, sourceId),
            ),
          )
          .all();
  const shared = transactionMatchedWithOthers(db, type, sourceId);
  return [...alone.map((r) => r.id), ...(shared ? [shared] : [])];
}

const isRecordRow = (type: string, sourceId: string) =>
  and(
    eq(bankTransactionMatchRecords.matchType, type),
    eq(bankTransactionMatchRecords.matchSourceId, sourceId),
  );

function transactionMatchedWithOthers(db: DatabaseClient, type: string, sourceId: string) {
  return db
    .select({ id: bankTransactionMatchRecords.bankTransactionSourceId })
    .from(bankTransactionMatchRecords)
    .where(isRecordRow(type, sourceId))
    .get()?.id;
}

/** Stores a transaction's match to several records. Its earlier match is already removed. */
export function saveMultipleMatch(
  db: DatabaseClient,
  txSourceId: string,
  records: MatchedRecord[],
  remainder: MatchRemainder | null = null,
) {
  clearDeletedMultipleMatch(db, txSourceId);
  db.insert(bankTransactionMatches)
    .values({
      bankTransactionSourceId: txSourceId,
      matchType: MULTIPLE_MATCH,
      matchSourceId: null,
      createdAt: new Date().toISOString(),
      remainderType: remainder?.type ?? null,
      remainderAmount: remainder?.amount ?? null,
      remainderAccountSourceId: remainder?.accountSourceId ?? null,
      remainderSourceId: remainder?.counterpartSourceId ?? null,
    })
    .run();
  for (const { type, sourceId } of records)
    db.insert(bankTransactionMatchRecords)
      .values({ matchType: type, matchSourceId: sourceId, bankTransactionSourceId: txSourceId })
      .run();
}

/**
 * Removes a transaction's match to several records, which stay in the books. When it goes because
 * one of them was deleted, the whole match (`deleted`) is kept on the transaction as `deletedMatch`,
 * like the match to one deleted record, so a sync doesn't book an expense for the whole amount beside
 * the others, and restoring the record matches all of them again. A manual Unmatch leaves no mark: the
 * line is unmatched like any other.
 */
export function removeMultipleMatch(
  db: DatabaseClient,
  txSourceId: string,
  deleted?: DeletedGroup,
) {
  // Lock Date (#211): in an account with its own ledger account the match posts.
  assertTransactionUnlocked(db, "bankTransactions", txSourceId);
  const tx = db
    .select({ rawJson: bankTransactions.rawJson })
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, txSourceId))
    .get();
  // The remainder goes with the match (#1563); a restore books it again, without the other side.
  const remainder = matchRemainder(db, txSourceId);
  if (deleted && remainder)
    deleted = { ...deleted, remainder: { ...remainder, counterpartSourceId: null } };
  releaseRemainderCounterpart(db, txSourceId);
  db.delete(bankTransactionMatches)
    .where(eq(bankTransactionMatches.bankTransactionSourceId, txSourceId))
    .run();
  const raw = isRecord(tx?.rawJson) ? tx.rawJson : {};
  db.update(bankTransactions)
    .set({
      status: "unmatched",
      matchedExpenseSourceId: null,
      ...(deleted
        ? { rawJson: { ...raw, deletedMatch: { matchType: MULTIPLE_MATCH, ...deleted } } }
        : {}),
    })
    .where(eq(bankTransactions.sourceId, txSourceId))
    .run();
}

/**
 * Forgets that a transaction's match to several records went with a deleted record, once it is
 * matched again: a later Unmatch shouldn't leave it marked.
 */
export function clearDeletedMultipleMatch(db: DatabaseClient, txSourceId: string) {
  const tx = db
    .select({ rawJson: bankTransactions.rawJson })
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, txSourceId))
    .get();
  if (!isRecord(tx?.rawJson)) return;
  const deleted = tx.rawJson.deletedMatch;
  if (!isRecord(deleted) || deleted.matchType !== MULTIPLE_MATCH) return;
  const { deletedMatch: _, ...rest } = tx.rawJson;
  db.update(bankTransactions)
    .set({ rawJson: rest })
    .where(eq(bankTransactions.sourceId, txSourceId))
    .run();
}

/**
 * A deleted record no longer accounts for a bank transaction it was matched to with others: the
 * amounts don't add up without it, so the transaction goes back to unmatched.
 */
export function unmatchFromOthers(db: DatabaseClient, type: string, sourceId: string) {
  const lines = transactionsMatchedTo(db, type, sourceId);
  const shared = transactionMatchedWithOthers(db, type, sourceId);
  if (lines.length < 2 && !shared) return;
  const records = shared ? matchedRecords(db, shared) : [{ type, sourceId }];
  for (const line of lines) removeMultipleMatch(db, line, { records, lines });
}

/** Puts another record of the same amount in the place of one matched with others. */
export function replaceMatchedRecord(db: DatabaseClient, from: MatchedRecord, to: MatchedRecord) {
  const txSourceId = transactionMatchedWithOthers(db, from.type, from.sourceId);
  if (!txSourceId) return;
  assertTransactionUnlocked(db, "bankTransactions", txSourceId);
  db.update(bankTransactionMatchRecords)
    .set({ matchType: to.type, matchSourceId: to.sourceId })
    .where(isRecordRow(from.type, from.sourceId))
    .run();
}
