import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { createDatabase } from "../db/client";
import { importDomainRecord, normalizeEstimateStatus, normalizeInvoiceStatus } from "../importers";
import {
  decodeJwtPayload,
  isRecord,
  resolveImportIdentity,
  money,
  numberOrNull,
  sourceId,
  stringOrNull,
  type DownloadedFileManifestEntry,
  type ImportContext,
  type JsonRecord,
} from "../importers/context";
import { resolveStoredFilePath } from "../importers/stored-files";
import { getConfig } from "./lib/config";
import { countryToCode } from "../shared/countries";
import type { SnapshotManifest } from "../shared/types";

const USAGE = `Usage: npm run freshbooks:import -- [--snapshot=<dir>] [--business=<id>] [--mode=merge|refresh] [--no-backup]

  --mode=merge    (default) Add records that are new in FreshBooks. Records that were
                  imported before are left alone, so edits made in Freshbos are kept.
  --mode=refresh  Overwrite previously imported records with the FreshBooks copy.
                  Records created in Freshbos are never touched in either mode.
  --business=<id> FreshBooks business id to import when the account has several.
  --no-backup     Skip the automatic database backup taken before importing.`;

const argValue = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(`--${name}=`.length);
if (process.argv.includes("--help")) {
  console.log(USAGE);
  process.exit(0);
}
const mode = argValue("mode") ?? "merge";
if (mode !== "merge" && mode !== "refresh") {
  console.error(`Unknown --mode=${mode}.\n\n${USAGE}`);
  process.exit(1);
}

const config = await getConfig();
const snapshotDir = await resolveSnapshotDir(config.importDir);
const manifest = JSON.parse(await readFile(path.join(snapshotDir, "manifest.json"), "utf8")) as SnapshotManifest;
const downloadedFiles = await loadDownloadedFilesManifest(config.importDir);
const { sqlite } = createDatabase(config.databaseUrl);
const now = new Date().toISOString();

if (!process.argv.includes("--no-backup")) {
  await backupDatabase();
}

const identity = resolveImportIdentity(await loadRecordsFor("users"), {
  businessId: argValue("business") ?? manifest.businessId ?? null,
  accountId: manifest.accountId ?? null,
  baseCurrency: await inferBaseCurrency(),
});
console.log(
  `Importing FreshBooks business ${identity.businessSourceId} (${mode} mode)${identity.baseCurrency ? `, base currency ${identity.baseCurrency}` : ""}`,
);

const ctx: ImportContext = {
  sqlite,
  importedAt: now,
  importDir: config.importDir,
  downloadedFiles,
  identity,
};

cleanupStaleRows();
await importManifest();

let imported = 0;
let skippedExisting = 0;
const alreadyImported = sqlite.prepare("SELECT 1 FROM source_records WHERE endpoint_id = ? AND source_id = ? LIMIT 1");
for (const entry of manifest.entries.filter((item) => item.status === "ok")) {
  const records = await loadEndpointRecords(snapshotDir, entry.files);
  // Report snapshots are read-only data from FreshBooks, so they are always refreshed.
  const skipExisting = mode === "merge" && !entry.endpointId.startsWith("report:");
  const runBatch = sqlite.transaction((batch: unknown[]) => {
    for (const raw of batch) {
      if (!isRecord(raw)) continue;
      if (skipExisting && alreadyImported.get(entry.endpointId, sourceId(raw))) {
        skippedExisting += 1;
        continue;
      }
      upsertSourceRecord(entry.endpointId, raw);
      importDomainRecord(ctx, entry.endpointId, raw);
      upsertBusinessResource(entry.endpointId, raw);
      if (!["clients", "invoices", "estimates", "payments", "expenses"].includes(entry.endpointId)) {
        upsertGeneric(entry.endpointId, raw);
      }
      imported += 1;
    }
  });
  runBatch(records);
}

linkTimeEntriesToInvoices();
const logoFileSourceId = await importLogoFile();
importBusinessSettings(logoFileSourceId);

sqlite.close();
console.log(
  `Imported ${imported} records from ${snapshotDir}` +
    (skippedExisting ? ` (${skippedExisting} previously imported records left unchanged; use --mode=refresh to overwrite them)` : ""),
);

/**
 * Only removes stale rows that a previous import itself created. Records created
 * in Freshbos (source ids starting with "local-") are never touched by an import.
 */
function cleanupStaleRows() {
  sqlite.exec(`DELETE FROM report_runs WHERE source_id = report_type;`);
}

async function backupDatabase() {
  const dbPath = config.databaseUrl.replace(/^file:/, "");
  if (dbPath === ":memory:" || !existsSync(dbPath)) return;
  const backupDir = path.join(path.dirname(path.resolve(dbPath)), "backups");
  await mkdir(backupDir, { recursive: true });
  const dest = path.join(backupDir, `pre-import-${now.replace(/[:.]/g, "-")}.sqlite`);
  await sqlite.backup(dest);
  console.log(`Backed up the database to ${dest}`);
}

async function loadRecordsFor(endpointId: string): Promise<unknown[]> {
  const entry = manifest.entries.find((item) => item.endpointId === endpointId && item.status === "ok");
  if (!entry) return [];
  return loadEndpointRecords(snapshotDir, entry.files);
}

/** FreshBooks' users/me does not always carry a base currency, so fall back to the most used invoice currency. */
async function inferBaseCurrency(): Promise<string | null> {
  const counts = new Map<string, number>();
  for (const raw of await loadRecordsFor("invoices")) {
    if (!isRecord(raw)) continue;
    const code = stringOrNull(raw.currency_code) ?? money(raw.amount).code;
    if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

async function loadDownloadedFilesManifest(
  importDir: string,
): Promise<Record<string, DownloadedFileManifestEntry>> {
  const manifestPath = path.join(importDir, "files", "downloaded-manifest.json");
  if (!existsSync(manifestPath)) return {};
  try {
    const raw = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
    if (isRecord(raw)) {
      if (isRecord(raw.files)) {
        return raw.files as Record<string, DownloadedFileManifestEntry>;
      }
      return raw as Record<string, DownloadedFileManifestEntry>;
    }
    return {};
  } catch {
    return {};
  }
}

async function loadEndpointRecords(snapshotDirPath: string, files: string[]): Promise<unknown[]> {
  const recordsFile = files.find((file) => file.endsWith("records.json"));
  if (recordsFile) {
    const fullPath = path.join(snapshotDirPath, recordsFile);
    if (existsSync(fullPath)) {
      return JSON.parse(await readFile(fullPath, "utf8")) as unknown[];
    }
  }

  const pageFiles = files.filter((file) => path.basename(file).startsWith("page-")).sort();
  const collected: unknown[] = [];
  for (const pageFile of pageFiles) {
    const fullPath = path.join(snapshotDirPath, pageFile);
    if (!existsSync(fullPath)) continue;
    const pageJson = JSON.parse(await readFile(fullPath, "utf8")) as unknown;
    if (Array.isArray(pageJson)) {
      collected.push(...pageJson);
    } else if (isRecord(pageJson) && isRecord(pageJson.response)) {
      const resp = pageJson.response;
      const result = isRecord(resp.result) ? resp.result : resp;
      for (const value of Object.values(result)) {
        if (Array.isArray(value)) {
          collected.push(...value);
          break;
        }
      }
    }
  }
  return collected;
}

async function importManifest() {
  sqlite
    .prepare(
      `INSERT INTO source_exports (id, created_at, account_id, business_id, manifest_json)
       VALUES (@id, @createdAt, @accountId, @businessId, @manifestJson)
       ON CONFLICT(id) DO UPDATE SET
         created_at = excluded.created_at,
         account_id = excluded.account_id,
         business_id = excluded.business_id,
         manifest_json = excluded.manifest_json`,
    )
    .run({
      id: manifest.id,
      createdAt: manifest.createdAt,
      accountId: manifest.accountId ?? null,
      businessId: manifest.businessId ?? null,
      manifestJson: JSON.stringify(manifest),
    });
}

function linkTimeEntriesToInvoices() {
  const rows = sqlite
    .prepare(
      `SELECT invoice_source_id, modern_time_entries_json
       FROM invoice_lines
       WHERE modern_time_entries_json IS NOT NULL
         AND modern_time_entries_json != '[]'`,
    )
    .all() as Array<{ invoice_source_id: string; modern_time_entries_json: string }>;

  const updateTe = sqlite.prepare("UPDATE time_entries SET invoice_source_id = ? WHERE source_id = ?");
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.modern_time_entries_json) as unknown[];
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        const teId = isRecord(item) ? stringOrNull(item.id) : stringOrNull(item);
        if (teId) {
          updateTe.run(row.invoice_source_id, teId);
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
}

async function importLogoFile(): Promise<string | null> {
  const logoSourceId = `logo:${identity.businessSourceId}`;
  let logoSrc: string | null = null;
  for (const inv of await loadRecordsFor("invoices")) {
    const pres = isRecord(inv) && isRecord(inv.presentation) ? inv.presentation : undefined;
    const src = pres ? stringOrNull(pres.image_logo_src) : null;
    if (src) {
      logoSrc = src;
      break;
    }
  }
  const downloaded = downloadedFiles[logoSourceId];
  if (!logoSrc && !downloaded) return null;

  const hasDownloaded = Boolean(downloaded?.localPath && existsSync(resolveStoredFilePath(config.importDir, downloaded.localPath)));
  const decoded = decodeJwtPayload(logoSrc?.split("/").pop() ?? null);
  const originalFilename = downloaded?.originalFilename ?? stringOrNull(decoded?.original_filename);

  sqlite
    .prepare(
      `INSERT INTO files (
        source_id, original_filename, media_type, byte_length, sha256, local_path,
        storage_status, source_jwt, source_bucket, source_key, source_filename,
        downloaded_at, raw_json
      ) VALUES (
        @sourceId, @originalFilename, @mediaType, @byteLength, @sha256, @localPath,
        @storageStatus, @sourceJwt, @sourceBucket, @sourceKey, @sourceFilename,
        @downloadedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        original_filename = excluded.original_filename,
        media_type = excluded.media_type,
        byte_length = excluded.byte_length,
        sha256 = COALESCE(excluded.sha256, files.sha256),
        local_path = COALESCE(excluded.local_path, files.local_path),
        storage_status = CASE
          WHEN excluded.storage_status = 'downloaded' THEN 'downloaded'
          ELSE files.storage_status
        END,
        downloaded_at = COALESCE(excluded.downloaded_at, files.downloaded_at),
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: logoSourceId,
      originalFilename,
      mediaType: downloaded?.mediaType ?? stringOrNull(decoded?.media_type) ?? "image/png",
      byteLength: downloaded?.byteLength ?? numberOrNull(decoded?.length),
      sha256: hasDownloaded ? downloaded?.sha256 ?? null : null,
      localPath: hasDownloaded ? downloaded?.localPath ?? null : null,
      storageStatus: hasDownloaded ? "downloaded" : "metadata_only",
      sourceJwt: null,
      sourceBucket: stringOrNull(decoded?.bucket),
      sourceKey: stringOrNull(decoded?.key),
      sourceFilename: stringOrNull(decoded?.filename) ?? originalFilename,
      downloadedAt: hasDownloaded ? downloaded?.downloadedAt ?? null : null,
      rawJson: JSON.stringify({ image_logo_src: logoSrc, downloaded: downloaded ?? null }),
    });

  sqlite
    .prepare("DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?")
    .run(logoSourceId, "business", identity.businessSourceId);
  sqlite
    .prepare(
      `INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation)
       VALUES (?, ?, ?, ?)`,
    )
    .run(logoSourceId, "business", identity.businessSourceId, "logo");
  return logoSourceId;
}

/**
 * Fill business settings from the imported FreshBooks business. A re-import (or
 * an import into a business created during onboarding) only fills settings that
 * are still empty: anything the user has edited in Freshbos is kept. Payment and
 * email credentials are never imported.
 */
function importBusinessSettings(logoFileSourceId: string | null) {
  const biz = sqlite
    .prepare(
      `SELECT name, default_currency_code, country, address_street, address_city,
              address_province, address_postal_code, address_country, phone_number
       FROM businesses WHERE source_id = ?`,
    )
    .get(identity.businessSourceId) as
    | {
        name: string | null;
        default_currency_code: string | null;
        country: string | null;
        address_street: string | null;
        address_city: string | null;
        address_province: string | null;
        address_postal_code: string | null;
        address_country: string | null;
        phone_number: string | null;
      }
    | undefined;
  const user = sqlite
    .prepare("SELECT first_name, last_name, email FROM users WHERE source_id = ?")
    .get(identity.userSourceId) as { first_name: string | null; last_name: string | null; email: string | null } | undefined;

  const values = {
    companyName: biz?.name ?? null,
    ownerName: [user?.first_name, user?.last_name].filter(Boolean).join(" ") || null,
    email: user?.email ?? null,
    phone: biz?.phone_number ?? null,
    street: biz?.address_street ?? null,
    city: biz?.address_city ?? null,
    province: biz?.address_province ?? null,
    postalCode: biz?.address_postal_code ?? null,
    country: countryToCode(biz?.address_country ?? biz?.country) ?? biz?.address_country ?? biz?.country ?? null,
    baseCurrency: biz?.default_currency_code ?? identity.baseCurrency,
    logoFileSourceId,
  };

  const settingsRows = sqlite.prepare("SELECT business_source_id FROM business_settings").all() as Array<{
    business_source_id: string | null;
  }>;
  const target =
    settingsRows.find((row) => row.business_source_id === identity.businessSourceId)?.business_source_id ??
    (settingsRows.length === 1 ? settingsRows[0]!.business_source_id : undefined);

  if (target === undefined) {
    sqlite
      .prepare(
        `INSERT INTO business_settings (
          business_source_id, company_name, owner_name, email, phone, street, city, province,
          postal_code, country, base_currency, logo_file_source_id, raw_json
        ) VALUES (
          @businessSourceId, @companyName, @ownerName, @email, @phone, @street, @city, @province,
          @postalCode, @country, @baseCurrency, @logoFileSourceId, @rawJson
        )
        ON CONFLICT(business_source_id) DO NOTHING`,
      )
      .run({
        ...values,
        businessSourceId: identity.businessSourceId,
        rawJson: JSON.stringify({ imported_from: "freshbooks", business_source_id: identity.businessSourceId }),
      });
    return;
  }

  sqlite
    .prepare(
      `UPDATE business_settings SET
        company_name = COALESCE(NULLIF(company_name, ''), @companyName),
        owner_name = COALESCE(NULLIF(owner_name, ''), @ownerName),
        email = COALESCE(NULLIF(email, ''), @email),
        phone = COALESCE(NULLIF(phone, ''), @phone),
        street = COALESCE(NULLIF(street, ''), @street),
        city = COALESCE(NULLIF(city, ''), @city),
        province = COALESCE(NULLIF(province, ''), @province),
        postal_code = COALESCE(NULLIF(postal_code, ''), @postalCode),
        country = COALESCE(NULLIF(country, ''), @country),
        base_currency = COALESCE(NULLIF(base_currency, ''), @baseCurrency),
        logo_file_source_id = COALESCE(NULLIF(logo_file_source_id, ''), @logoFileSourceId)
      WHERE business_source_id IS @target`,
    )
    .run({ ...values, target });
}
function upsertSourceRecord(endpointId: string, raw: JsonRecord) {
  const summary = summarizeRecord(endpointId, raw);

  sqlite
    .prepare(
      `INSERT INTO source_records (
        id, export_id, endpoint_id, source_id, source_number, display_name, status,
        currency_code, amount, updated_at, raw_json, imported_at
      ) VALUES (
        @id, @exportId, @endpointId, @sourceId, @sourceNumber, @displayName, @status,
        @currencyCode, @amount, @updatedAt, @rawJson, @importedAt
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        export_id = excluded.export_id,
        source_number = excluded.source_number,
        display_name = excluded.display_name,
        status = excluded.status,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json,
        imported_at = excluded.imported_at`,
    )
    .run({
      id: `${endpointId}:${summary.sourceId}`,
      exportId: manifest.id,
      endpointId,
      sourceId: summary.sourceId,
      sourceNumber: summary.sourceNumber,
      displayName: summary.displayName,
      status: summary.status,
      currencyCode: summary.currencyCode,
      amount: summary.amount,
      updatedAt: summary.updatedAt,
      rawJson: JSON.stringify(raw),
      importedAt: now,
    });
}

function upsertBusinessResource(endpointId: string, raw: JsonRecord) {
  const summary = summarizeRecord(endpointId, raw);

  sqlite
    .prepare(
      `INSERT INTO business_resources (
        endpoint_id, source_id, source_number, title, client_source_id, project_source_id,
        invoice_source_id, parent_source_id, status, type, currency_code, amount, balance,
        start_date, end_date, issue_date, due_date, updated_at, visibility_state, raw_json
      ) VALUES (
        @endpointId, @sourceId, @sourceNumber, @title, @clientSourceId, @projectSourceId,
        @invoiceSourceId, @parentSourceId, @status, @type, @currencyCode, @amount, @balance,
        @startDate, @endDate, @issueDate, @dueDate, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        source_number = excluded.source_number,
        title = excluded.title,
        client_source_id = excluded.client_source_id,
        project_source_id = excluded.project_source_id,
        invoice_source_id = excluded.invoice_source_id,
        parent_source_id = excluded.parent_source_id,
        status = excluded.status,
        type = excluded.type,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        balance = excluded.balance,
        start_date = excluded.start_date,
        end_date = excluded.end_date,
        issue_date = excluded.issue_date,
        due_date = excluded.due_date,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      endpointId,
      sourceId: summary.sourceId,
      sourceNumber: summary.sourceNumber,
      title: summary.displayName,
      clientSourceId: stringOrNull(raw.clientid ?? raw.customerid ?? raw.client_id),
      projectSourceId: stringOrNull(raw.projectid ?? raw.project_id),
      invoiceSourceId: stringOrNull(raw.invoiceid ?? raw.invoice_id),
      parentSourceId: stringOrNull(raw.parentid ?? raw.parent_id ?? raw.billid ?? raw.bill_id),
      status: summary.status,
      type: stringOrNull(raw.type ?? raw.project_type ?? raw.billing_method),
      currencyCode: summary.currencyCode,
      amount: summary.amount,
      balance: money(raw.outstanding ?? raw.balance ?? raw.outstanding_balance).amount,
      startDate: stringOrNull(raw.started_at ?? raw.start_date ?? raw.date_min),
      endDate: stringOrNull(raw.ended_at ?? raw.end_date ?? raw.date_max),
      issueDate: stringOrNull(raw.create_date ?? raw.date ?? raw.issued_at),
      dueDate: stringOrNull(raw.due_date),
      updatedAt: summary.updatedAt,
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

function upsertGeneric(endpointId: string, raw: JsonRecord) {
  const summary = summarizeRecord(endpointId, raw);
  sqlite
    .prepare(
      `INSERT INTO generic_resources (
        endpoint_id, source_id, title, status, amount, currency_code, updated_at, visibility_state, raw_json
      ) VALUES (
        @endpointId, @sourceId, @title, @status, @amount, @currencyCode, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      endpointId,
      sourceId: summary.sourceId,
      title: summary.displayName,
      status: summary.status,
      amount: summary.amount,
      currencyCode: summary.currencyCode,
      updatedAt: summary.updatedAt,
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

async function resolveSnapshotDir(importDir: string): Promise<string> {
  const explicit = process.argv.find((arg) => arg.startsWith("--snapshot="))?.slice("--snapshot=".length);
  if (explicit) return explicit;

  const rawDir = path.join(importDir, "raw");
  const entries = existsSync(rawDir) ? await readdir(rawDir, { withFileTypes: true }) : [];
  const latest = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .at(-1);

  if (!latest) {
    console.error(`No snapshots found in ${rawDir}. Run \`npm run freshbooks:export\` first, or pass --snapshot=<dir>.`);
    process.exit(1);
  }
  return path.join(rawDir, latest);
}

function summarizeRecord(endpointId: string, raw: JsonRecord) {
  const recordMoney = money(raw.amount ?? raw.total ?? raw.balance);
  let status = stringOrNull(
    raw.v3_status ?? raw.ui_status ?? raw.payment_status ?? raw.display_status ?? raw.status ?? raw.complete,
  );
  if (endpointId === "invoices") status = normalizeInvoiceStatus(raw);
  if (endpointId === "estimates") status = normalizeEstimateStatus(raw);

  return {
    sourceId: sourceId(raw),
    sourceNumber: stringOrNull(
      raw.invoice_number ?? raw.estimate_number ?? raw.credit_number ?? raw.number ?? raw.code ?? raw.account_number,
    ),
    displayName:
      stringOrNull(raw.organization) ??
      stringOrNull(raw.vendor) ??
      stringOrNull(raw.name) ??
      stringOrNull(raw.account_name) ??
      stringOrNull(raw.title) ??
      stringOrNull(raw.description) ??
      stringOrNull(raw.invoice_number) ??
      stringOrNull(raw.estimate_number) ??
      `${endpointId}:${sourceId(raw)}`,
    status,
    currencyCode: recordMoney.code ?? stringOrNull(raw.currency_code),
    amount: recordMoney.amount,
    updatedAt: stringOrNull(raw.updated ?? raw.updated_at ?? raw.created_at),
  };
}
