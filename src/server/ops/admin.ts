/**
 * Seeding and backup endpoints: load an exported database into the Durable Object
 * (`pnpm run cf:export-seed`, `pnpm run restore`) and export it (`pnpm run backup`). Access "admin": they need `Authorization: Bearer <ADMIN_SEED_TOKEN>`
 * and do not exist (404) when no token is configured.
 */
import { z } from "zod";
import { splitSqlStatements } from "../../db/d1-adapter";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { defineOp, OpError } from "./types";

export const status = defineOp({
  access: "admin",
  run: ({ sqlite, databaseSize }) => {
    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    const counts: Record<string, number> = {};
    let totalRows = 0;
    for (const t of tables) {
      const row = sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM "${t.name.replaceAll('"', "")}"`)
        .get() as { cnt: number } | undefined;
      const cnt = Number(row?.cnt ?? 0);
      counts[t.name] = cnt;
      totalRows += cnt;
    }
    return {
      ok: true as const,
      tableCount: tables.length,
      totalRows,
      databaseSize: databaseSize(),
      counts,
    };
  },
});

export const SeedSqlInput = z.union([
  z.object({ statements: z.array(z.string()) }),
  z.object({ sql: z.string() }),
]);

export const SeedFileInput = z.object({
  key: z
    .string()
    .min(1)
    .max(500)
    .refine((k) => !k.includes("..") && !k.startsWith("/"), "Invalid key"),
  contentType: z.string().max(200),
  bytes: z.instanceof(Uint8Array),
});

/** Stores one seeded file through the app's file storage (used when there's no R2 bucket). */
export const seedFile = defineOp({
  access: "admin",
  input: SeedFileInput,
  run: async ({ storage }, input) => {
    await storage.put(input.key, input.bytes, input.contentType);
    return {
      ok: true as const,
      key: input.key,
      byteLength: input.bytes.byteLength,
      contentType: input.contentType,
    };
  },
});

export const seedSql = defineOp({
  access: "admin",
  input: SeedSqlInput,
  run: ({ sqlite, databaseSize }, input) => {
    const statements = ("statements" in input ? input.statements : splitSqlStatements(input.sql))
      .map((s) => s.trim())
      .filter(Boolean);
    if (statements.length === 0) throw new OpError(400, "No SQL statements provided");
    const runBatch = sqlite.transaction((batch: string[]) => {
      for (const stmt of batch) sqlite.exec(stmt);
    });
    runBatch(statements);
    return {
      ok: true as const,
      statementsExecuted: statements.length,
      databaseSize: databaseSize(),
    };
  },
});

/** Tables a backup leaves out: sign-in sessions and one-time tokens (including OAuth states) expire anyway and are not data. */
const EXPORT_EXCLUDED_TABLES = new Set(["auth_sessions", "auth_tokens", "freshbooks_oauth_states"]);

export const ExportTableInput = z.object({
  table: z.string().min(1).max(128),
  /** Return rows with rowid greater than this (paging). */
  afterRowid: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(2000).default(500),
});

function exportableTables(sqlite: SqliteDatabase): string[] {
  const rows = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name).filter((name) => !EXPORT_EXCLUDED_TABLES.has(name));
}

/** GET-like listing for backups: every exportable table with its row count. */
export const exportTables = defineOp({
  access: "admin",
  run: ({ sqlite }) => {
    const tables = exportableTables(sqlite).map((name) => {
      const row = sqlite.prepare(`SELECT COUNT(*) AS cnt FROM "${name}"`).get() as
        | { cnt: number }
        | undefined;
      return { name, rows: Number(row?.cnt ?? 0) };
    });
    return { ok: true as const, exportedAt: new Date().toISOString(), tables };
  },
});

/**
 * One page of a table's rows, in rowid order. Binary values come back as `{ "$hex": "..." }`.
 * `pnpm run backup` pages through every table and writes SQL that `pnpm run restore` loads.
 */
export const exportTable = defineOp({
  access: "admin",
  input: ExportTableInput,
  run: ({ sqlite }, { table, afterRowid, limit }) => {
    if (!exportableTables(sqlite).includes(table))
      throw new OpError(404, `Unknown table '${table}'`);
    const rows = sqlite
      .prepare(
        `SELECT rowid AS "__rowid", * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      )
      .all(afterRowid, limit) as Array<Record<string, unknown>>;
    let nextAfterRowid: number | null = null;
    const out = rows.map((row) => {
      nextAfterRowid = Number(row.__rowid);
      const copy: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) {
        if (k === "__rowid") continue;
        copy[k] =
          v instanceof Uint8Array || v instanceof ArrayBuffer
            ? { $hex: Buffer.from(v as Uint8Array).toString("hex") }
            : v;
      }
      return copy;
    });
    return {
      ok: true as const,
      table,
      rows: out,
      nextAfterRowid: rows.length === limit ? nextAfterRowid : null,
    };
  },
});
