import type Database from "better-sqlite3";

export type JsonRecord = Record<string, unknown>;

export type DownloadedFileManifestEntry = {
  fileSourceId: string;
  attachmentSourceId?: string | null;
  expenseSourceId?: string | null;
  /** Storage key relative to `<importDir>/files` (older manifests: a cwd-relative or absolute path). */
  localPath: string;
  sha256: string;
  byteLength: number;
  mediaType?: string | null;
  originalFilename?: string | null;
  downloadedAt: string;
};

/**
 * Identity of the FreshBooks user/business being imported. Resolved from the
 * snapshot itself (users/me + business_memberships + manifest), never hardcoded.
 */
export type ImportIdentity = {
  /** FreshBooks identity id of the user who ran the export. */
  userSourceId: string;
  /** FreshBooks business id that is being imported. */
  businessSourceId: string;
  /** FreshBooks accounting account id (the "systemid") of that business. */
  accountSourceId: string | null;
  /** ISO 4217 base currency of the imported business, when known. */
  baseCurrency: string | null;
  /** IANA timezone of the imported business, when known. */
  timezone: string | null;
};

export type ImportContext = {
  sqlite: Database.Database;
  importedAt: string;
  /** FreshBooks import cache (`<FRESHBOS_DATA_DIR>/freshbooks`). Downloaded files' `localPath` keys resolve under `<importDir>/files`. */
  importDir: string;
  downloadedFiles?: Record<string, DownloadedFileManifestEntry>;
  identity: ImportIdentity;
};

/** Resolve the importing user/business from a users/me payload and manifest ids. */
export function resolveImportIdentity(
  usersMeRecords: unknown[],
  options: { businessId?: string | null; accountId?: string | null; baseCurrency?: string | null } = {},
): ImportIdentity {
  const me = usersMeRecords.find(isRecord);
  if (!me) {
    throw new Error(
      "The snapshot has no users/me record, so the importing user and business cannot be determined. Re-run `npm run freshbooks:export`.",
    );
  }
  const u = isRecord(me.response) ? me.response : me;
  const userSourceId = stringOrNull(u.identity_id ?? u.id ?? me.id);
  if (!userSourceId) throw new Error("users/me in the snapshot has no user id.");

  const memberships = (Array.isArray(u.business_memberships) ? u.business_memberships : []).filter(isRecord);
  const businesses = memberships.map((m) => (isRecord(m.business) ? m.business : m));
  const wantedBusiness = stringOrNull(options.businessId);
  const wantedAccount = stringOrNull(options.accountId);
  let business =
    (wantedBusiness && businesses.find((b) => stringOrNull(b.id) === wantedBusiness)) ||
    (wantedAccount && businesses.find((b) => stringOrNull(b.account_id) === wantedAccount)) ||
    undefined;
  if (!business && !wantedBusiness && !wantedAccount && businesses.length === 1) business = businesses[0];
  if (!business) {
    const options = businesses.map((b) => `${stringOrNull(b.id)} (${stringOrNull(b.name) ?? "unnamed"})`).join(", ");
    throw new Error(
      `Could not determine which FreshBooks business to import. Pass --business=<id>. Businesses in this snapshot: ${options || "none"}.`,
    );
  }

  const businessSourceId = stringOrNull(business.id);
  if (!businessSourceId) throw new Error("The selected FreshBooks business has no id.");

  return {
    userSourceId,
    businessSourceId,
    accountSourceId: stringOrNull(business.account_id) ?? wantedAccount,
    baseCurrency: stringOrNull(business.base_currency_code ?? business.currency_code) ?? stringOrNull(options.baseCurrency),
    timezone: stringOrNull(business.timezone),
  };
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

export function numberOrNull(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) return Number(value);
  return null;
}

export function booleanToInteger(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value ? 1 : 0;
  return null;
}

export function money(value: unknown): { amount: string | null; code: string | null } {
  if (isRecord(value)) {
    return {
      amount: stringOrNull(value.amount),
      code: stringOrNull(value.code),
    };
  }

  return {
    amount: stringOrNull(value),
    code: null,
  };
}

export function sourceId(raw: JsonRecord): string {
  if (raw.parentEndpointId && raw.parentSourceId) {
    return `${raw.parentEndpointId}:${raw.parentSourceId}`;
  }

  return String(
    raw.id ??
      raw.userid ??
      raw.invoiceid ??
      raw.estimateid ??
      raw.expenseid ??
      raw.logid ??
      raw.itemid ??
      raw.taxid ??
      raw.projectid ??
      raw.serviceid ??
      raw.callbackid ??
      raw.billid ??
      raw.bill_paymentid ??
      raw.vendorid ??
      raw.creditid ??
      raw.other_incomeid ??
      raw.taskid ??
      raw.accountid ??
      raw.detailid ??
      raw.sub_accountid ??
      raw.identity_id ??
      Buffer.from(JSON.stringify(raw)).toString("base64url").slice(0, 48),
  );
}

export function decodeJwtPayload(jwt: string | null): JsonRecord | null {
  if (!jwt) return null;
  const [, payload] = jwt.split(".");
  if (!payload) return null;

  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as JsonRecord;
  } catch {
    return null;
  }
}
