import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "../db/client";
import { sourceExports, sourceRecords } from "../db/schema";
import { isRecord, numberOrNull, sourceId as recordSourceId } from "../importers/context";
import { liveReferencedClientIds, missingReferencedClientIds } from "../importers/records";
import { getConfig } from "./lib/config";
import type { SnapshotManifest, ValidationCheck } from "../shared/types";

const config = await getConfig();
const { db, sqlite } = createDatabase(config.databaseUrl);
const latestExport = db.select().from(sourceExports).orderBy(sourceExports.createdAt).all().at(-1);

if (!latestExport) {
  console.log(
    "No imported snapshot found. Run `pnpm run freshbooks:export` and `pnpm run freshbooks:import` first.",
  );
  process.exitCode = 1;
} else {
  const manifest = latestExport.manifestJson as SnapshotManifest;
  const checks: ValidationCheck[] = [];

  const snapshotRecords = new Map<string, unknown[]>();
  for (const entry of manifest.entries) {
    if (entry.status !== "ok") continue;
    snapshotRecords.set(entry.endpointId, await loadEntryRecords(manifest.id, entry));
  }
  const referencedClients = liveReferencedClientIds(snapshotRecords);

  for (const entry of manifest.entries) {
    if (entry.status !== "ok") {
      checks.push({
        id: `coverage:${entry.endpointId}`,
        label: `${entry.label} coverage`,
        status: "fail",
        details: entry.error ?? "Endpoint was not exported.",
      });
      continue;
    }

    const count = db
      .select()
      .from(sourceRecords)
      .where(eq(sourceRecords.endpointId, entry.endpointId))
      .all().length;
    const expected = expectedRecordCount(
      entry,
      snapshotRecords.get(entry.endpointId),
      referencedClients,
    );

    checks.push({
      id: `count:${entry.endpointId}`,
      label: `${entry.label} count`,
      status: count === expected ? "pass" : "fail",
      details: `FreshBooks rows: ${entry.records}; distinct source entities: ${expected}; SQLite source_records: ${count}`,
    });
  }

  checks.push(validateClientReferences());
  checks.push(validateInvoiceBalances());
  checks.push(validatePaymentTotals());

  console.table(checks);
  if (checks.some((check) => check.status === "fail")) process.exitCode = 1;
}

sqlite.close();

function validateClientReferences(): ValidationCheck {
  const missing = [...missingReferencedClientIds(sqlite)].sort();
  if (missing.length > 0) {
    return {
      id: "clients:references",
      label: "Client references",
      status: "fail",
      details: `${missing.length} missing client(s) referenced by live records: ${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ", …" : ""}`,
    };
  }
  const archived = (
    sqlite
      .prepare(
        `SELECT COUNT(*) AS n FROM clients
         WHERE visibility_state = 2 AND json_valid(raw_json)
           AND json_extract(raw_json, '$.deleted_in_freshbooks') = 1`,
      )
      .get() as { n: number }
  ).n;
  return {
    id: "clients:references",
    label: "Client references",
    status: "pass",
    details: archived
      ? `All live records point to an existing client (${archived} archived from deleted FreshBooks clients)`
      : "All live records point to an existing client",
  };
}

function validateInvoiceBalances(): ValidationCheck {
  const row = sqlite
    .prepare(
      `SELECT
        COUNT(*) AS count,
        SUM(CAST(COALESCE(amount, '0') AS REAL)) AS total,
        SUM(CAST(COALESCE(outstanding, '0') AS REAL)) AS outstanding
       FROM invoices`,
    )
    .get() as { count: number; total: number | null; outstanding: number | null };

  return {
    id: "invoice:balances",
    label: "Invoice totals",
    status: "pass",
    details: `${row.count} invoices, total ${formatNumber(row.total)}, outstanding ${formatNumber(row.outstanding)}`,
  };
}

function validatePaymentTotals(): ValidationCheck {
  const row = sqlite
    .prepare(
      `SELECT COUNT(*) AS count, SUM(CAST(COALESCE(amount, '0') AS REAL)) AS total
       FROM payments`,
    )
    .get() as { count: number; total: number | null };

  return {
    id: "payment:totals",
    label: "Payment totals",
    status: "pass",
    details: `${row.count} payments, total ${formatNumber(row.total)}`,
  };
}

function formatNumber(value: number | null): string {
  return (value ?? 0).toFixed(2);
}

async function loadEntryRecords(
  exportId: string,
  entry: SnapshotManifest["entries"][number],
): Promise<unknown[]> {
  const recordsFile = entry.files.find((file) => file.endsWith("records.json"));
  if (!recordsFile) return [];

  const recordsPath = path.join(config.importDir, "raw", exportId, recordsFile);
  return JSON.parse(await readFile(recordsPath, "utf-8")) as unknown[];
}

function expectedRecordCount(
  entry: SnapshotManifest["entries"][number],
  records: unknown[] | undefined,
  referencedClients: Set<string>,
): number {
  if (!records || records.length === 0) {
    return entry.files.some((file) => file.endsWith("records.json")) ? 0 : entry.records;
  }
  const parsed = records.filter(isRecord);
  const relevant =
    entry.endpointId === "clients"
      ? parsed.filter(
          (raw) => numberOrNull(raw.vis_state) !== 1 || referencedClients.has(recordSourceId(raw)),
        )
      : parsed;
  return new Set(relevant.map(recordSourceId)).size;
}
