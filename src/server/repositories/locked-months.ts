/**
 * A locked month that changes anyway shows it.
 *
 * The lock date refuses edits (lock-date.ts) and the settings of a closed period are kept
 * (period-closes.ts), but every report is worked out again from the records. An import, an update or a
 * mistake in the app could still move a closed month, and nobody would see it. So the figures of a month
 * are kept when it is locked, and compared with today's when someone opens the reports.
 *
 * Kept per month and currency: what was posted to every account, and the income and expenses of the
 * cash basis (cash received is in the accounts, so a change to cash-basis tax shows in its income).
 *
 * Only whole months that are over are kept. Reopening a month keeps its figures: once it is locked
 * again, what changed in between shows, until someone keeps the new figures.
 */
import { asc, max } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { lockedMonths } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { fromMinor, toMinor } from "../../shared/business";
import type { LockedMonthChange } from "../../shared/locked-months";
import { addDays } from "../../shared/report-presets";
import { digest } from "../request-receipts";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import { financialLockDate } from "./lock-date";
import { eachLedgerLine, runReport } from "./reports";
import { withRequestCache } from "./request-cache";

/**
 * By currency, account type and account: its id, because a renamed account is still the same one. An import that
 * gives a default account another id changes it here too (mergeSeededDefaultAccount).
 */
type Figures = Record<string, { currency: string; label: string; amount: number }>;

const TYPE_ORDER = ["income", "expense", "liability", "asset", "equity"];
const CREDIT_TYPES = new Set(["income", "liability", "equity"]);
const CASH_ROWS = ["Total Income", "Cost of Goods Sold", "Total Expenses"];

/** The last month that is locked from its first day to its last, and over; null when none is. */
function lastLockedMonth(db: DatabaseClient): string | null {
  const lock = financialLockDate(db);
  if (!lock) return null;
  const today = businessToday(loadReportBusinessInfo(db));
  const firstOpen = addDays(lock, 1);
  // The month before the one with the first open day (or today) in it.
  const month = (firstOpen < today ? firstOpen : today).slice(0, 7);
  return addDays(`${month}-01`, -1).slice(0, 7);
}

/** The figures of every month with activity, up to and including `through`. */
function figuresByMonth(db: DatabaseClient, through: string): Map<string, Figures> {
  type Sum = { currency: string; label: string; order: number; mills: number };
  const sums = new Map<string, Map<string, Sum>>();
  const add = (month: string, account: string, sum: Sum) => {
    const figures = sums.get(month) ?? new Map<string, Sum>();
    sums.set(month, figures);
    const key = `${sum.currency} ${account}`;
    figures.set(key, { ...sum, mills: (figures.get(key)?.mills ?? 0) + sum.mills });
  };
  const currencies = new Set<string>();
  withRequestCache(db, () => {
    eachLedgerLine(db, (l) => {
      const month = (l.userEnteredDate ?? "").slice(0, 7);
      if (!month || month > through) return;
      const net = toMinor(l.debitAmount, 3) - toMinor(l.creditAmount, 3);
      const sub = l.subAccountName === l.accountName ? "" : l.subAccountName;
      const number = [l.accountNumber, l.subAccountNumber].filter(Boolean).join("-");
      const name = sub ? `${l.accountName}: ${sub}` : l.accountName;
      // Without an id: a default account in books locked before their chart was made, or an imported line.
      const account =
        l.accountSourceId ?? (l.accountNumber ? `default-${l.accountNumber}` : l.accountName);
      add(month, `${l.accountType} ${account}/${l.subAccountSourceId ?? sub}`, {
        currency: l.currencyCode,
        label: number ? `${name} (${number})` : name,
        order: TYPE_ORDER.indexOf(l.accountType),
        mills: CREDIT_TYPES.has(l.accountType) ? -net : net,
      });
      currencies.add(l.currencyCode);
    });
    // Five calendar years at a time: the most months the report has columns for.
    const fives = new Set(
      [...sums.keys()].map((month) => Number(month.slice(0, 4))).map((year) => year - (year % 5)),
    );
    for (const currency of currencies)
      for (const from of fives) {
        const { rows } = runReport(db, "profit-loss", {
          start: `${from}-01-01`,
          end: `${from + 4}-12-31`,
          currency,
          method: "cash",
          groupBy: "month",
        });
        for (const row of CASH_ROWS) {
          const label = `${row} (cash basis)`;
          const cells = rows.find((r) => r.label === row)?.cells.slice(0, 60) ?? [];
          cells.forEach((amount, i) => {
            const month = `${from + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
            const mills = toMinor(amount, 3);
            if (month <= through)
              add(month, label, { currency, label, order: TYPE_ORDER.length, mills });
          });
        }
      }
  });
  const out = new Map<string, Figures>();
  for (const [month, figures] of sums) {
    const kept = [...figures]
      .filter(([, f]) => f.mills !== 0)
      .sort(([, a], [, b]) => a.order - b.order)
      .map(([key, { currency, label, mills }]) => {
        return [key, { currency, label, amount: fromMinor(mills, 3) }] as const;
      });
    if (kept.length > 0) out.set(month, Object.fromEntries(kept));
  }
  return out;
}

function keep(db: DatabaseClient, months: Iterable<[string, Figures]>): void {
  const keptAt = new Date().toISOString();
  for (const [month, figuresJson] of months)
    db.insert(lockedMonths)
      .values({ month, figuresJson, keptAt })
      .onConflictDoUpdate({ target: lockedMonths.month, set: { figuresJson, keptAt } })
      .run();
}

/**
 * Keeps the figures of months that are locked and have none yet. Call it after the lock date changes and
 * at start-up. It never stops either of them: what failed is tried again at the next start-up.
 */
export function keepLockedMonths(db: DatabaseClient): void {
  try {
    const through = lastLockedMonth(db);
    if (!through) return;
    const newest = db
      .select({ month: max(lockedMonths.month) })
      .from(lockedMonths)
      .get()?.month;
    if (newest && newest >= through) return;
    const figures = figuresByMonth(db, through);
    // The last month gets a row even when nothing happened in it: up to there, no row means no activity.
    if (!figures.has(through)) figures.set(through, {});
    keep(
      db,
      [...figures].filter(([month]) => !newest || month > newest),
    );
  } catch (err) {
    console.warn(
      `[${APP_NAME}] Keeping the figures of the locked months failed:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * What changed in the locked months since their figures were kept, oldest month first. `version` says
 * which changes these are: an admin keeps the ones on their screen, not what came after.
 */
export function lockedMonthChanges(db: DatabaseClient) {
  const changes: LockedMonthChange[] = [];
  const facts: string[] = [];
  let now = new Map<string, Figures>();
  const rows = db.select().from(lockedMonths).orderBy(asc(lockedMonths.month)).all();
  const locked = lastLockedMonth(db);
  const newest = rows.at(-1)?.month;
  if (locked && newest) {
    const through = locked < newest ? locked : newest;
    now = figuresByMonth(db, through);
    const kept = new Map(rows.map((r) => [r.month, r]));
    for (const month of [...new Set([...kept.keys(), ...now.keys()])].sort()) {
      if (month > through) break;
      const before = (kept.get(month)?.figuresJson ?? {}) as Figures;
      const after = now.get(month) ?? {};
      const changed = Object.entries({ ...before, ...after })
        .map(([key, { currency, label }]) => ({
          key,
          currency,
          label,
          before: before[key]?.amount ?? 0,
          after: after[key]?.amount ?? 0,
        }))
        .filter((f) => f.before !== f.after);
      for (const f of changed) facts.push(`${month} ${f.key} ${f.before} ${f.after}`);
      for (const currency of new Set(changed.map((f) => f.currency))) {
        const figures = changed
          .filter((f) => f.currency === currency)
          .map(({ label, before, after }) => ({ label, before, after }));
        const keptAt = Object.keys(before).length > 0 ? kept.get(month)!.keptAt : null;
        changes.push({ month, currency, keptAt, figures });
      }
    }
  }
  return { changes, version: digest(facts.sort()), now };
}

/**
 * Keeps today's figures for the locked months that changed, and says what they were and are; null when
 * the changes aren't those of `version` any more.
 */
export function keepChangedMonths(db: DatabaseClient, version: string): LockedMonthChange[] | null {
  const { changes, version: current, now } = lockedMonthChanges(db);
  if (current !== version) return null;
  const months = new Set(changes.map((c) => c.month));
  keep(
    db,
    [...months].map((month): [string, Figures] => [month, now.get(month) ?? {}]),
  );
  return changes;
}
