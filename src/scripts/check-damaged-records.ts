import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../db/schema";
import { getConfig } from "./lib/config";
import { findDamagedRecords, formatDamagedRecordsReport } from "./lib/check-damaged-records";

const USAGE = `Usage: pnpm run books:check-damaged [--db=<path>] [--window=<seconds>] [--json]

Lists records that are worth a look (likely repeats saved close together,
payments whose client differs from their invoice's client, payments with no
invoice and no credit, and tax payments that look ~100x too big).
Strictly read-only; changes nothing.

  --db=<path>        SQLite database file (defaults to DATABASE_URL)
  --window=<seconds> Max seconds apart for likely repeats (default 300)
  --json             Machine-readable JSON output`;

const argValue = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length);

if (process.argv.includes("--help")) {
  console.log(USAGE);
} else {
  const config = await getConfig();
  const dbPath = (argValue("db") ?? config.databaseUrl).replace(/^file:/, "");
  if (dbPath !== ":memory:" && !existsSync(dbPath)) {
    console.error(`Database file not found: ${dbPath}`);
    process.exitCode = 1;
  } else {
    const windowArg = argValue("window");
    const repeatWindowSeconds =
      windowArg && Number.isFinite(Number(windowArg)) && Number(windowArg) >= 0
        ? Number(windowArg)
        : undefined;
    const asJson = process.argv.includes("--json");

    const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
    const db = drizzle(sqlite, { schema });
    try {
      const result = findDamagedRecords(db, sqlite, { repeatWindowSeconds });
      console.log(asJson ? JSON.stringify(result, null, 2) : formatDamagedRecordsReport(result));
    } finally {
      sqlite.close();
    }
  }
}
