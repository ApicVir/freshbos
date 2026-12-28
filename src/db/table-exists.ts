/**
 * Whether the database has this table. Asks for its columns: a search of `sqlite_master` reads every
 * table and index there is, and Cloudflare counts those rows each time an idle object starts again.
 */
export function tableExists(
  db: { prepare(sql: string): { all(...params: unknown[]): unknown[] } },
  table: string,
): boolean {
  return db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all().length > 0;
}
