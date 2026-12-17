/**
 * Back up a running Freshbos Worker (or `vp dev`): every database table, plus a script that
 * downloads the uploaded files from R2.
 *
 *   ADMIN_SEED_TOKEN=... pnpm run backup [--url https://books.example.com] [--dest ./backups]
 *
 * Needs the ADMIN_SEED_TOKEN secret on the Worker (the /api/admin/* endpoints don't exist without
 * it). The URL defaults to APP_URL, then http://localhost:5173. Writes
 * `<dest>/freshbos-<timestamp>/`:
 *   - database.sql       every table's rows (sign-in sessions and one-time tokens are left out)
 *   - manifest.json      table row counts and the time of the export
 *   - download-files.sh  `cf r2 objects get` for each stored file (receipts, logos, attachments)
 *
 * The database file holds password hashes, bank credentials and Settings secrets (encrypted when
 * SETTINGS_ENCRYPTION_KEY is set): keep backups private. Restore with `pnpm run restore`.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

/** Restore order: source_exports before source_records (the only foreign key). */
const FIRST_TABLES = ["source_exports"];

type Cell = string | number | null | { $hex: string };

export function sqlLiteral(value: Cell | boolean | undefined): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "object" && typeof value.$hex === "string")
    return `X'${value.$hex.replaceAll(/[^0-9a-f]/gi, "")}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function bucketName(): Promise<string> {
  try {
    const text = await readFile(path.resolve("cloudflare.config.ts"), "utf-8");
    return text.match(/bindings\.r2\(\s*\{\s*name:\s*"([^"]+)"/)?.[1] ?? "freshbos-receipts";
  } catch {
    return "freshbos-receipts";
  }
}

async function main() {
  const token = process.env.ADMIN_SEED_TOKEN?.trim();
  if (!token)
    throw new Error(
      "Set ADMIN_SEED_TOKEN to the admin token configured on the Worker (cf workers secrets / .dev.vars).",
    );
  const base = (arg("url") ?? process.env.APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
  const destRoot = path.resolve(arg("dest") ?? process.env.FRESHBOS_BACKUP_DIR ?? "./backups");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const call = async (method: "GET" | "POST", body?: unknown) => {
    const res = await fetch(`${base}/api/admin/export`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`${method} /api/admin/export failed (${res.status}): ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };

  const listing = (await call("GET")) as {
    exportedAt: string;
    tables: Array<{ name: string; rows: number }>;
  };
  const tables = [...listing.tables].sort((a, b) => {
    const ai = FIRST_TABLES.indexOf(a.name);
    const bi = FIRST_TABLES.indexOf(b.name);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.name.localeCompare(b.name);
  });

  const lines: string[] = [
    `-- Freshbos backup of ${base} at ${listing.exportedAt}`,
    "-- Restore with: pnpm run restore --file <this file>",
  ];
  // Clear every table first (children before parents), then insert.
  for (const t of [...tables].reverse()) lines.push(`DELETE FROM ${ident(t.name)};`);
  // Sessions and one-time links aren't backed up; a restore signs everyone out.
  lines.push(`DELETE FROM "auth_sessions";`, `DELETE FROM "auth_tokens";`);
  const fileKeys: string[] = [];
  let total = 0;
  for (const t of tables) {
    let after = 0;
    for (;;) {
      const page = (await call("POST", { table: t.name, afterRowid: after, limit: 1000 })) as {
        rows: Array<Record<string, Cell>>;
        nextAfterRowid: number | null;
      };
      for (const row of page.rows) {
        const cols = Object.keys(row);
        lines.push(
          `INSERT OR REPLACE INTO ${ident(t.name)} (${cols.map(ident).join(", ")}) VALUES (${cols.map((c) => sqlLiteral(row[c])).join(", ")});`,
        );
        if (t.name === "files" && typeof row.local_path === "string" && row.local_path)
          fileKeys.push(row.local_path);
        total++;
      }
      if (page.nextAfterRowid === null) break;
      after = page.nextAfterRowid;
    }
    process.stdout.write(`\rExported ${total} rows...`);
  }

  const dir = path.join(destRoot, `freshbos-${listing.exportedAt.replaceAll(/[:.]/g, "-")}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, "database.sql"), `${lines.join("\n")}\n`, { mode: 0o600 });
  await writeFile(
    path.join(dir, "manifest.json"),
    `${JSON.stringify({ source: base, ...listing, files: fileKeys.length }, null, 2)}\n`,
  );
  const bucket = await bucketName();
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const script = [
    "#!/bin/sh",
    `# Downloads the ${fileKeys.length} stored files from the R2 bucket "${bucket}" into ./files.`,
    "# Run from this directory, logged in to the same Cloudflare account (npx cf auth login).",
    "set -e",
    ...fileKeys.map(
      (key) =>
        `mkdir -p "files/$(dirname ${quote(key)})" && npx cf r2 objects get ${quote(key)} --bucket-name ${quote(bucket)} > ${quote(`files/${key}`)}`,
    ),
  ].join("\n");
  await writeFile(path.join(dir, "download-files.sh"), `${script}\n`);
  await chmod(path.join(dir, "download-files.sh"), 0o755);
  console.log(
    `\nBackup written to ${dir} (${total} rows in ${tables.length} tables, ${fileKeys.length} files listed in download-files.sh).`,
  );
}

main().catch((err) => {
  console.error(`Backup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
