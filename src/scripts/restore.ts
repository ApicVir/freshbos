/**
 * Restore a backup made with `pnpm run backup` into a running Freshbos Worker (or `vp dev`).
 *
 *   ADMIN_SEED_TOKEN=... pnpm run restore --file backups/freshbos-<time>/database.sql [--url https://books.example.com] --yes
 *
 * REPLACES every table in the target with the backup's rows (everyone is signed out). Needs the
 * ADMIN_SEED_TOKEN secret on the Worker. Files: run the backup's download-files.sh, then upload
 * them with `pnpm exec cf r2 objects put <key> --bucket-name <bucket> --file files/<key>` (same keys).
 */
import { readFile } from "node:fs/promises";
import { splitSqlStatements } from "../db/d1-adapter";

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function main() {
  const file = arg("file");
  if (!file)
    throw new Error("Usage: pnpm run restore --file <backup>/database.sql [--url <app url>] --yes");
  const token = process.env.ADMIN_SEED_TOKEN?.trim();
  if (!token)
    throw new Error(
      "Set ADMIN_SEED_TOKEN to the admin token configured on the Worker (cf workers secrets / .dev.vars).",
    );
  const base = (arg("url") ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
  if (!process.argv.includes("--yes")) {
    throw new Error(
      `This replaces ALL data at ${base} with ${file}. Run again with --yes to continue.`,
    );
  }
  const statements = splitSqlStatements(await readFile(file, "utf-8"))
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("--"));
  const deletes = statements.filter((s) => /^DELETE FROM/i.test(s));
  const inserts = statements.filter((s) => !/^DELETE FROM/i.test(s));
  // Clearing runs in one transaction; inserts go in batches that stay well under the request limit.
  const batches: string[][] = [deletes];
  let batch: string[] = [];
  let size = 0;
  for (const s of inserts) {
    if (batch.length && (batch.length >= 500 || size + s.length > 8 * 1024 * 1024)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(s);
    size += s.length;
  }
  if (batch.length) batches.push(batch);

  let done = 0;
  for (const b of batches) {
    if (!b.length) continue;
    const res = await fetch(`${base}/api/admin/seed-sql`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ statements: b }),
    });
    if (!res.ok)
      throw new Error(
        `Restore failed after ${done} statements (${res.status}): ${(await res.text()).slice(0, 300)}`,
      );
    done += b.length;
    process.stdout.write(`\rRestored ${done}/${statements.length} statements...`);
  }
  console.log(`\nRestore complete. Sign in again at ${base}.`);
}

main().catch((err) => {
  console.error(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
