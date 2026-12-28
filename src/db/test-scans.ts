/**
 * Test-only: which tables statements read from end to end. Cloudflare counts every row a scan
 * passes, so a scan that runs on every request or every start is what uses up the daily limit.
 */
import type Database from "better-sqlite3";

export type Statement = { query: string; bindings: unknown[] };

/** What gets longer with the books, and SQLite's own list of tables and indexes. */
const LONG_TABLES = new Set([
  "app_events",
  "bank_transactions",
  "bills",
  "clients",
  "estimates",
  "expenses",
  "invoice_automation_runs",
  "invoice_lines",
  "invoices",
  "payments",
  "projects",
  "sent_emails",
  "sqlite_master",
  "time_entries",
]);

/** The long tables these statements scan, other than through a partial index. */
export function scannedTables(sqlite: Database.Database, statements: Statement[]): string[] {
  const partial = new Set(
    (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '%WHERE%'")
        .all() as Array<{ name: string }>
    ).map((index) => index.name),
  );
  const scanned = new Set<string>();
  for (const { query, bindings } of statements) {
    if (!/^\s*(select|with|update|delete)\b/i.test(query)) continue;
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bindings) as Array<{
      detail: string;
    }>;
    for (const { detail } of plan) {
      const [, table, index] = /^SCAN (\w+)(?:.* INDEX (\w+))?/.exec(detail) ?? [];
      if (table && LONG_TABLES.has(table) && !(index && partial.has(index))) scanned.add(table);
    }
  }
  return [...scanned].sort();
}
