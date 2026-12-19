/**
 * Agreements clients e-sign (#361). FreshBooks has no standalone contracts (it e-signs proposals
 * only); this builds on the proposal e-signature (signer name, IP address and browser) and adds
 * templates, several signers, a signing order, drawn signatures, a countersignature, reminders,
 * expiry, voiding and a signed PDF with an audit trail.
 *
 * Life of an agreement:
 * - draft: the text (rich text with merge fields such as {{client.name}}) and signers can change.
 * - Send: the merge fields are filled in and the result is frozen (`contentHtml`) with its SHA-256
 *   (`contentHash`, over agreementHashInput). Each signer gets a private link (a public_tokens row
 *   of type "agreement_signer"). With a signing order, only the first signer is emailed; each next
 *   one is emailed when the one before signs.
 * - Signing checks the frozen text still matches its fingerprint, and that the signer signs the
 *   text they were shown (the page posts the fingerprint it displayed): a changed agreement can't be
 *   signed. The signature (typed, or drawn plus the typed name), time, IP address and browser are
 *   kept, and every step is written to `agreement_events`, the audit trail.
 * - When everyone has signed: awaiting_countersign (when the business countersigns), then
 *   completed. Completing renders the signed PDF (text, signatures, audit trail page), stores it in
 *   R2 with its SHA-256, emails it to every signer, and runs the "when signed" action: send the
 *   linked invoice, or activate the linked recurring template.
 * - A signer can decline (with a reason); the business can void it; it expires on its sign-by date.
 *   The DO alarm (runAgreementsStep) expires agreements and emails reminders.
 *
 * Signer emails carry the signing link, so they go straight through the transport; the copy kept
 * in the client's email history has the link left out.
 */
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import type { SqliteDatabase } from "../../db/d1-adapter";
import {
  agreementEvents,
  agreementSigners,
  agreementTemplates,
  agreements,
  clientContacts,
  clients,
  estimates,
  invoices,
  projects,
  recurringProfiles,
  sentEmails,
} from "../../db/schema";
import { addressLines, clientAddress } from "../../shared/address";
import { agreementTranslator } from "../../shared/agreement-i18n";
import type { AgreementTranslate } from "../../shared/agreement-i18n";
import {
  agreementHashInput,
  checkSignature,
  cleanSignerText,
  fillMergeFields,
  sha256Hex,
  signatureImageBytes,
  unknownMergeFields,
} from "../../shared/agreements";
import type {
  AgreementMergeKey,
  AgreementStatus,
  SignerStatus,
  StoredSignature,
} from "../../shared/agreements";
import { APP_NAME } from "../../shared/app-info";
import { normalizeDocumentLanguage, resolveDocumentLocale } from "../../shared/document-i18n";
import { formatMinor, moneyFractionDigits, parseMinor } from "../../shared/money";
import { sanitizeRichText } from "../../shared/rich-text";
import { isRecord } from "../app-helpers";
import type { FileStorage } from "../file-storage";
import { resumeTemplateSchedule } from "../recurring/recurring";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { executeResourceAction, updateTypedResource } from "../repositories/resources";
import {
  getOrCreatePublicToken,
  resolvePublicToken,
  revokePublicToken,
} from "../services/auth-store";
import { loadDocumentLogo } from "../services/document-assets";
import {
  createEmailTransport,
  isEmailConfigured,
  resolveEmailTransportConfig,
  sendEmail,
} from "../services/email-service";
import { pdfImageFrom } from "../services/pdf-image";
import { generateAgreementPdfBuffer } from "../services/pdf-service";
import {
  agreementImageDigests,
  loadAgreementPdfImages,
  storedFileExists,
} from "./agreement-images";
import type { AgreementPdfSignature } from "../services/pdf-service";
import { getBusinessProfile } from "../settings-store";

export type AgreementRow = typeof agreements.$inferSelect;
export type SignerRow = typeof agreementSigners.$inferSelect;
export type AgreementEventRow = typeof agreementEvents.$inferSelect;
type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type AgreementDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  storage: FileStorage;
  recordEvent: RecordEvent;
  /** The app's address for signing links (APP_URL), or null when it isn't known. */
  linkBase: string | null;
};

/** Who did something: a team member, or a signer through their link. */
export type Actor = { userSourceId?: string | null; name: string; email?: string | null };
/** Where a signer's request came from, for the audit trail. */
export type RequestInfo = { ip: string | null; userAgent: string | null };

/** An error the API returns with this status. */
export class AgreementError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const MAX_SIGNERS = 10;
const MAX_TITLE = 200;
/** Automatic reminders per signer, at most. */
export const MAX_AUTO_REMINDERS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const nowIso = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export function loadAgreement(db: DatabaseClient, sourceId: string): AgreementRow | undefined {
  return db
    .select()
    .from(agreements)
    .where(and(eq(agreements.sourceId, sourceId), isNull(agreements.deletedAt)))
    .get();
}

export function requireAgreement(db: DatabaseClient, sourceId: string): AgreementRow {
  const row = loadAgreement(db, sourceId);
  if (!row) throw new AgreementError(404, "Agreement not found");
  return row;
}

export function loadSigners(db: DatabaseClient, agreementSourceId: string): SignerRow[] {
  return db
    .select()
    .from(agreementSigners)
    .where(eq(agreementSigners.agreementSourceId, agreementSourceId))
    .orderBy(asc(agreementSigners.position))
    .all();
}

export function loadEvents(db: DatabaseClient, agreementSourceId: string): AgreementEventRow[] {
  return db
    .select()
    .from(agreementEvents)
    .where(eq(agreementEvents.agreementSourceId, agreementSourceId))
    .orderBy(asc(agreementEvents.id))
    .all();
}

function addEvent(
  db: DatabaseClient,
  ev: {
    agreementSourceId: string;
    signerSourceId?: string | null;
    action: string;
    actor?: string | null;
    email?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    detail?: string | null;
    contentHash?: string | null;
  },
) {
  db.insert(agreementEvents)
    .values({
      agreementSourceId: ev.agreementSourceId,
      signerSourceId: ev.signerSourceId ?? null,
      action: ev.action,
      actor: ev.actor ?? null,
      email: ev.email ?? null,
      ip: ev.ip ?? null,
      userAgent: ev.userAgent ? ev.userAgent.slice(0, 300) : null,
      detail: ev.detail ? ev.detail.slice(0, 2000) : null,
      contentHash: ev.contentHash ?? null,
      createdAt: nowIso(),
    })
    .run();
}

function setAgreement(db: DatabaseClient, sourceId: string, values: Partial<AgreementRow>) {
  db.update(agreements)
    .set({ ...values, updatedAt: nowIso() })
    .where(eq(agreements.sourceId, sourceId))
    .run();
}

function setSigner(db: DatabaseClient, sourceId: string, values: Partial<SignerRow>) {
  db.update(agreementSigners).set(values).where(eq(agreementSigners.sourceId, sourceId)).run();
}

/** The agreement's language: its own, else the client's (as documents), else the business's. */
export function agreementLanguage(db: DatabaseClient, row: AgreementRow): string {
  const own = normalizeDocumentLanguage(row.language);
  if (own) return own;
  const client = row.clientSourceId
    ? db
        .select({ language: clients.language, pCountry: clients.pCountry })
        .from(clients)
        .where(eq(clients.sourceId, row.clientSourceId))
        .get()
    : undefined;
  return resolveDocumentLocale({
    clientLanguage: client?.language,
    clientCountry: client?.pCountry,
    businessLocale: getBusinessProfile(db).locale,
  }).language;
}

function localeFor(db: DatabaseClient, row: AgreementRow): string {
  const client = row.clientSourceId
    ? db
        .select({ language: clients.language, pCountry: clients.pCountry })
        .from(clients)
        .where(eq(clients.sourceId, row.clientSourceId))
        .get()
    : undefined;
  return resolveDocumentLocale({
    clientLanguage: row.language || client?.language,
    clientCountry: client?.pCountry,
    businessLocale: getBusinessProfile(db).locale,
  }).locale;
}

export function formatAgreementDate(locale: string, iso: string | null | undefined): string {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
  } catch {
    return iso.slice(0, 10);
  }
}

function formatMoney(locale: string, amount: string | null | undefined, currency: string) {
  if (amount === null || amount === undefined || String(amount).trim() === "") return "";
  const minor = parseMinor(String(amount));
  if (minor === null) return "";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      ...moneyFractionDigits(currency),
    }).format(Number(formatMinor(minor)));
  } catch {
    return `${formatMinor(minor)} ${currency}`;
  }
}

export function clientName(row: typeof clients.$inferSelect | undefined | null): string {
  if (!row) return "";
  return (
    row.organization?.trim() ||
    [row.firstName, row.lastName].filter(Boolean).join(" ").trim() ||
    row.email ||
    ""
  );
}

// ---------------------------------------------------------------------------
// Merge fields
// ---------------------------------------------------------------------------

/** The values of the merge fields for an agreement, formatted in its client's locale. */
export function mergeValues(
  db: DatabaseClient,
  row: AgreementRow,
  today: string,
): Partial<Record<AgreementMergeKey, string>> {
  const locale = localeFor(db, row);
  const profile = getBusinessProfile(db);
  const client = row.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  const project = row.projectSourceId
    ? db.select().from(projects).where(eq(projects.sourceId, row.projectSourceId)).get()
    : undefined;
  const estimate = row.estimateSourceId
    ? db.select().from(estimates).where(eq(estimates.sourceId, row.estimateSourceId)).get()
    : undefined;
  const recurring = row.recurringProfileSourceId
    ? db
        .select()
        .from(recurringProfiles)
        .where(eq(recurringProfiles.sourceId, row.recurringProfileSourceId))
        .get()
    : undefined;
  const currency = row.currencyCode || client?.currencyCode || profile.currency || "USD";
  const businessAddress = [
    profile.address1,
    profile.address2,
    [profile.city, profile.province, profile.postalCode].filter(Boolean).join(" "),
    profile.country,
  ]
    .filter(Boolean)
    .join(", ");
  return {
    "client.name": clientName(client),
    "client.contact": [client?.firstName, client?.lastName].filter(Boolean).join(" "),
    "client.email": client?.email ?? "",
    "client.address": client ? addressLines(clientAddress(client), locale).join(", ") : "",
    "business.name": profile.name,
    "business.email": profile.email,
    "business.address": businessAddress,
    "agreement.number": row.agreementNumber,
    "agreement.title": row.title,
    "agreement.amount": formatMoney(locale, row.amount, currency),
    "agreement.effective_date": formatAgreementDate(locale, row.effectiveDate),
    "agreement.expiry_date": formatAgreementDate(locale, row.expiresOn),
    "project.name": project?.title ?? "",
    "estimate.number": estimate?.estimateNumber ?? "",
    "estimate.total": estimate
      ? formatMoney(locale, estimate.amount, estimate.currencyCode || currency)
      : "",
    "recurring.amount": recurring
      ? formatMoney(locale, recurring.amount, recurring.currencyCode || currency)
      : "",
    "recurring.frequency": recurring?.frequency ?? "",
    today: formatAgreementDate(locale, today),
  };
}

/** The agreement as signers will see it: title and sanitised HTML with the merge fields filled. */
export function renderAgreement(db: DatabaseClient, row: AgreementRow, today?: string) {
  const day = today ?? businessToday(loadReportBusinessInfo(db));
  const values = mergeValues(db, row, day);
  const title = fillMergeFields(row.title, values, { plain: true });
  const body = fillMergeFields(
    sanitizeRichText(row.bodyHtml, { allowFileId: (id) => storedFileExists(db, id) }),
    values,
  );
  return {
    title: title.text.trim() || row.agreementNumber,
    html: body.text,
    empty: [...new Set([...title.empty, ...body.empty])],
    unknown: [...new Set([...title.unknown, ...body.unknown])],
  };
}

/** SHA-256 of the content: the title, the HTML and the bytes of the images it shows (#409). */
export async function computeContentHash(
  deps: Pick<AgreementDeps, "db" | "storage">,
  row: Pick<AgreementRow, "title" | "contentHtml">,
) {
  const html = row.contentHtml ?? "";
  const images = await agreementImageDigests(deps.db, deps.storage, html);
  return sha256Hex(agreementHashInput(row.title, html, images));
}

/** Whether the frozen content (and its images) still matches the fingerprint taken when sent. */
export async function contentIntact(
  deps: Pick<AgreementDeps, "db" | "storage">,
  row: AgreementRow,
): Promise<boolean> {
  if (!row.contentHash || row.contentHtml === null) return true;
  return (await computeContentHash(deps, row)) === row.contentHash;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export type TemplateInput = { name?: unknown; title?: unknown; bodyHtml?: unknown };

function cleanTitle(value: unknown, fallback: string): string {
  const t = String(value ?? "")
    .replaceAll(/[\u0000-\u001f]/g, " ")
    .trim()
    .slice(0, MAX_TITLE);
  return t || fallback;
}

export function listTemplates(db: DatabaseClient) {
  return db
    .select()
    .from(agreementTemplates)
    .where(isNull(agreementTemplates.deletedAt))
    .orderBy(asc(agreementTemplates.name))
    .all();
}

export function saveTemplate(
  db: DatabaseClient,
  sourceId: string | null,
  input: TemplateInput,
  actor: Actor,
) {
  const now = nowIso();
  const name = cleanTitle(input.name, "Untitled template");
  const title = cleanTitle(input.title, name);
  const bodyHtml = sanitizeRichText(input.bodyHtml ?? "", {
    allowFileId: (id) => storedFileExists(db, id),
  });
  if (sourceId) {
    const existing = db
      .select()
      .from(agreementTemplates)
      .where(and(eq(agreementTemplates.sourceId, sourceId), isNull(agreementTemplates.deletedAt)))
      .get();
    if (!existing) throw new AgreementError(404, "Template not found");
    db.update(agreementTemplates)
      .set({ name, title, bodyHtml, updatedAt: now })
      .where(eq(agreementTemplates.sourceId, sourceId))
      .run();
    return { ...existing, name, title, bodyHtml, updatedAt: now };
  }
  const row = {
    sourceId: newId("agt"),
    name,
    title,
    bodyHtml,
    createdBy: actor.userSourceId ?? null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  db.insert(agreementTemplates).values(row).run();
  return row;
}

export function deleteTemplate(db: DatabaseClient, sourceId: string) {
  const res = db
    .update(agreementTemplates)
    .set({ deletedAt: nowIso() })
    .where(and(eq(agreementTemplates.sourceId, sourceId), isNull(agreementTemplates.deletedAt)))
    .run() as { changes?: number; rowsAffected?: number };
  return res;
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export type SignerInput = {
  name?: unknown;
  email?: unknown;
  clientContactSourceId?: unknown;
};

export type AgreementInput = {
  title?: unknown;
  bodyHtml?: unknown;
  templateSourceId?: unknown;
  clientSourceId?: unknown;
  projectSourceId?: unknown;
  estimateSourceId?: unknown;
  recurringProfileSourceId?: unknown;
  invoiceSourceId?: unknown;
  onSignedSendInvoice?: unknown;
  onSignedActivateRecurring?: unknown;
  amount?: unknown;
  currencyCode?: unknown;
  effectiveDate?: unknown;
  expiresOn?: unknown;
  signingOrder?: unknown;
  requiresCountersign?: unknown;
  reminderDays?: unknown;
  language?: unknown;
  signers?: SignerInput[];
};

const optId = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);
const optDate = (v: unknown) =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) ? v.trim() : null;

function exists(
  db: DatabaseClient,
  table: "clients" | "projects" | "estimates" | "invoices" | "recurringProfiles",
  id: string,
) {
  const t = { clients, projects, estimates, invoices, recurringProfiles }[table];
  return Boolean(db.select({ s: t.sourceId }).from(t).where(eq(t.sourceId, id)).get());
}

function nextAgreementNumber(db: DatabaseClient): string {
  const rows = db.select({ n: agreements.agreementNumber }).from(agreements).all();
  let max = 0;
  for (const r of rows) {
    const m = /(\d+)$/.exec(r.n ?? "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `AGR-${String(max + 1).padStart(4, "0")}`;
}

/** The fields of a draft from the request, checked. Only the keys given change. */
function draftValues(db: DatabaseClient, input: AgreementInput): Partial<AgreementRow> {
  const out: Partial<AgreementRow> = {};
  if ("title" in input) out.title = cleanTitle(input.title, "Agreement");
  if ("bodyHtml" in input)
    out.bodyHtml = sanitizeRichText(input.bodyHtml ?? "", {
      allowFileId: (id) => storedFileExists(db, id),
    });
  const links = [
    ["clientSourceId", "clients", "Client"],
    ["projectSourceId", "projects", "Project"],
    ["estimateSourceId", "estimates", "Estimate"],
    ["invoiceSourceId", "invoices", "Invoice"],
    ["recurringProfileSourceId", "recurringProfiles", "Recurring template"],
  ] as const;
  for (const [key, table, label] of links) {
    if (!(key in input)) continue;
    const id = optId(input[key]);
    if (id && !exists(db, table, id)) throw new AgreementError(400, `${label} not found`);
    out[key] = id;
  }
  if ("templateSourceId" in input) out.templateSourceId = optId(input.templateSourceId);
  if ("onSignedSendInvoice" in input) out.onSignedSendInvoice = input.onSignedSendInvoice === true;
  if ("onSignedActivateRecurring" in input)
    out.onSignedActivateRecurring = input.onSignedActivateRecurring === true;
  if ("amount" in input) {
    const raw = input.amount === null || input.amount === undefined ? "" : String(input.amount);
    if (raw.trim() && parseMinor(raw) === null)
      throw new AgreementError(400, "Amount isn't a number");
    out.amount = raw.trim() ? formatMinor(parseMinor(raw)!) : null;
  }
  if ("currencyCode" in input)
    out.currencyCode =
      typeof input.currencyCode === "string" && /^[A-Za-z]{3}$/.test(input.currencyCode.trim())
        ? input.currencyCode.trim().toUpperCase()
        : null;
  if ("effectiveDate" in input) out.effectiveDate = optDate(input.effectiveDate);
  if ("expiresOn" in input) out.expiresOn = optDate(input.expiresOn);
  if ("signingOrder" in input) out.signingOrder = input.signingOrder === true;
  if ("requiresCountersign" in input) out.requiresCountersign = input.requiresCountersign === true;
  if ("reminderDays" in input) {
    const n = Number(input.reminderDays);
    out.reminderDays =
      input.reminderDays === null || input.reminderDays === "" || !Number.isFinite(n) || n <= 0
        ? null
        : Math.min(30, Math.max(1, Math.round(n)));
  }
  if ("language" in input) out.language = normalizeDocumentLanguage(input.language);
  return out;
}

function replaceSigners(db: DatabaseClient, agreementSourceId: string, input: SignerInput[]) {
  if (input.length > MAX_SIGNERS)
    throw new AgreementError(400, `An agreement can have up to ${MAX_SIGNERS} signers.`);
  const rows = input.map((s, i) => {
    const email = String(s.email ?? "")
      .trim()
      .toLowerCase()
      .slice(0, 254);
    const name = cleanSignerText(s.name);
    if (!name) throw new AgreementError(400, `Signer ${i + 1} needs a name.`);
    if (!EMAIL_RE.test(email))
      throw new AgreementError(400, `Signer ${i + 1} needs a valid email address.`);
    const contact = optId(s.clientContactSourceId);
    return {
      sourceId: newId("ags"),
      agreementSourceId,
      position: i + 1,
      name,
      email,
      clientContactSourceId: contact,
      status: "pending" as SignerStatus,
    };
  });
  const emails = rows.map((r) => r.email);
  if (new Set(emails).size !== emails.length)
    throw new AgreementError(400, "Each signer needs a different email address.");
  db.delete(agreementSigners)
    .where(eq(agreementSigners.agreementSourceId, agreementSourceId))
    .run();
  for (const row of rows) db.insert(agreementSigners).values(row).run();
}

/** The client's contacts and main email as suggested signers. */
export function suggestedSigners(db: DatabaseClient, clientSourceId: string) {
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) return [];
  const out: Array<{ name: string; email: string; clientContactSourceId: string | null }> = [];
  if (client.email)
    out.push({
      name: [client.firstName, client.lastName].filter(Boolean).join(" ") || clientName(client),
      email: client.email.toLowerCase(),
      clientContactSourceId: null,
    });
  for (const c of db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, clientSourceId))
    .all()) {
    if (!c.email || out.some((o) => o.email === c.email!.toLowerCase())) continue;
    out.push({
      name: [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email,
      email: c.email.toLowerCase(),
      clientContactSourceId: c.sourceId,
    });
  }
  return out;
}

export function createAgreement(db: DatabaseClient, input: AgreementInput, actor: Actor) {
  const template = optId(input.templateSourceId)
    ? db
        .select()
        .from(agreementTemplates)
        .where(
          and(
            eq(agreementTemplates.sourceId, optId(input.templateSourceId)!),
            isNull(agreementTemplates.deletedAt),
          ),
        )
        .get()
    : undefined;
  if (optId(input.templateSourceId) && !template)
    throw new AgreementError(400, "Template not found");
  const values = draftValues(db, {
    ...input,
    title: input.title ?? template?.title,
    bodyHtml: input.bodyHtml ?? template?.bodyHtml ?? "",
  });
  const now = nowIso();
  const sourceId = newId("agr");
  db.insert(agreements)
    .values({
      ...values,
      sourceId,
      agreementNumber: nextAgreementNumber(db),
      title: values.title ?? "Agreement",
      bodyHtml: values.bodyHtml ?? "",
      status: "draft",
      createdBy: actor.userSourceId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  if (input.signers) replaceSigners(db, sourceId, input.signers);
  addEvent(db, { agreementSourceId: sourceId, action: "created", actor: actor.name });
  return requireAgreement(db, sourceId);
}

export function updateAgreement(
  db: DatabaseClient,
  sourceId: string,
  input: AgreementInput,
): AgreementRow {
  const row = requireAgreement(db, sourceId);
  if (row.status !== "draft")
    throw new AgreementError(
      409,
      "A sent agreement can't be changed. Void it and send a new one instead.",
    );
  setAgreement(db, sourceId, draftValues(db, input));
  if (input.signers) replaceSigners(db, sourceId, input.signers);
  return requireAgreement(db, sourceId);
}

/** Deletes a draft, or an agreement that's over (voided, declined, expired). Signed ones stay. */
export function deleteAgreement(
  { db, sqlite }: Pick<AgreementDeps, "db" | "sqlite">,
  sourceId: string,
) {
  const row = requireAgreement(db, sourceId);
  if (row.status === "sent" || row.status === "awaiting_countersign" || row.status === "completed")
    throw new AgreementError(
      409,
      row.status === "completed"
        ? "A signed agreement can't be deleted."
        : "Void the agreement before deleting it.",
    );
  setAgreement(db, sourceId, { deletedAt: nowIso() });
  for (const s of loadSigners(db, sourceId))
    revokePublicToken(sqlite, "agreement_signer", s.sourceId);
}

/** A new draft with the same text, links and signers (for one that was voided, declined or expired). */
export function duplicateAgreement(db: DatabaseClient, sourceId: string, actor: Actor) {
  const row = requireAgreement(db, sourceId);
  return createAgreement(
    db,
    {
      title: row.title,
      bodyHtml: row.bodyHtml,
      templateSourceId: null,
      clientSourceId: row.clientSourceId,
      projectSourceId: row.projectSourceId,
      estimateSourceId: row.estimateSourceId,
      recurringProfileSourceId: row.recurringProfileSourceId,
      invoiceSourceId: row.invoiceSourceId,
      onSignedSendInvoice: row.onSignedSendInvoice,
      onSignedActivateRecurring: row.onSignedActivateRecurring,
      amount: row.amount,
      currencyCode: row.currencyCode,
      effectiveDate: row.effectiveDate,
      signingOrder: row.signingOrder,
      requiresCountersign: row.requiresCountersign,
      reminderDays: row.reminderDays,
      language: row.language,
      signers: loadSigners(db, sourceId).map((s) => ({
        name: s.name,
        email: s.email,
        clientContactSourceId: s.clientContactSourceId,
      })),
    },
    actor,
  );
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

function businessName(db: DatabaseClient) {
  return getBusinessProfile(db).name || APP_NAME;
}

function requireEmail(deps: AgreementDeps) {
  if (!isEmailConfigured(deps.db))
    throw new AgreementError(
      400,
      "Set up email first (Settings → Email): signers get their signing link by email.",
    );
  if (!deps.linkBase)
    throw new AgreementError(
      503,
      "Set APP_URL first: the email links to your Freshbos address, and it isn't known yet.",
    );
}

export function signerLink(deps: AgreementDeps, signer: SignerRow): string {
  const token = getOrCreatePublicToken(deps.sqlite, "agreement_signer", signer.sourceId);
  return `${deps.linkBase ?? ""}/sign/${encodeURIComponent(token)}`;
}

type SignerEmailKind = "invite" | "reminder" | "completed" | "voided";

/**
 * Emails one signer. Invites and reminders carry their signing link, so they go straight through
 * the transport and the stored copy leaves the link out. Returns whether it was delivered.
 */
async function emailSigner(
  deps: AgreementDeps,
  row: AgreementRow,
  signer: SignerRow,
  kind: SignerEmailKind,
  attachment?: { filename: string; bytes: Uint8Array },
): Promise<boolean> {
  const config = resolveEmailTransportConfig(deps.db);
  const transport = createEmailTransport(config);
  if (!transport || !config.from) return false;
  const language = agreementLanguage(deps.db, row);
  const t = agreementTranslator(language);
  const locale = localeFor(deps.db, row);
  const business = businessName(deps.db);
  const title = row.title;
  const first = signer.name.split(/\s+/)[0] ?? "";
  const subjectKey = {
    invite: "emailInviteSubject",
    reminder: "emailReminderSubject",
    completed: "emailCompletedSubject",
    voided: "emailVoidedSubject",
  } as const;
  const introKey = {
    invite: "emailInviteIntro",
    reminder: "emailReminderIntro",
    completed: "emailCompletedIntro",
    voided: "emailVoidedIntro",
  } as const;
  const withLink = kind === "invite" || kind === "reminder";
  const compose = (link: string) =>
    [
      first ? t("emailGreeting", { name: first }) : t("emailGreetingNoName"),
      t(introKey[kind], { business, title }),
      ...(withLink ? [`${t("emailLink")}\n${link}`] : []),
      ...(withLink && row.expiresOn
        ? [t("emailSignBy", { date: formatAgreementDate(locale, row.expiresOn) })]
        : []),
      ...(withLink ? [t("emailLinkPrivate")] : []),
      business,
    ].join("\n\n");
  const subject = t(subjectKey[kind], { title, business }).replaceAll(/\s+/g, " ").slice(0, 300);
  let status: "sent" | "failed" = "sent";
  let errorMessage: string | null = null;
  try {
    await transport.send({
      from: config.from,
      fromName: config.fromName,
      replyTo: config.replyTo,
      to: [signer.email],
      cc: [],
      subject,
      body: compose(withLink ? signerLink(deps, signer) : ""),
      ...(attachment
        ? {
            fileAttachments: [
              {
                filename: attachment.filename,
                mediaType: "application/pdf",
                buffer: Buffer.from(attachment.bytes),
              },
            ],
          }
        : {}),
    });
  } catch (err) {
    status = "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  const emailSourceId = `email-${crypto.randomUUID()}`;
  const sentAt = nowIso();
  deps.db
    .insert(sentEmails)
    .values({
      sourceId: emailSourceId,
      clientSourceId: row.clientSourceId,
      entityType: "agreement",
      entitySourceId: row.sourceId,
      toEmail: signer.email,
      ccEmail: null,
      subject,
      body: compose("[private signing link, not stored]"),
      status,
      sentAt,
      rawJson: {
        id: emailSourceId,
        entity_type: "agreement",
        kind,
        status,
        sent_at: sentAt,
        provider: transport.provider,
        delivery_detail:
          status === "sent" ? `Delivered via ${transport.label}` : `Error: ${errorMessage}`,
      },
    })
    .run();
  return status === "sent";
}

/** Emails a signer their link and marks them sent (also used for the next signer in order). */
async function inviteSigner(deps: AgreementDeps, row: AgreementRow, signer: SignerRow) {
  const at = nowIso();
  setSigner(deps.db, signer.sourceId, { status: "sent", sentAt: at });
  const delivered = await emailSigner(deps, row, { ...signer, status: "sent" }, "invite");
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: signer.sourceId,
    action: delivered ? "sent" : "send_failed",
    actor: signer.name,
    email: signer.email,
  });
  return delivered;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** Sends a draft: fills the merge fields, freezes the text with its SHA-256 and emails the signers. */
export async function sendAgreement(deps: AgreementDeps, sourceId: string, actor: Actor) {
  const { db } = deps;
  const row = requireAgreement(db, sourceId);
  if (row.status !== "draft") throw new AgreementError(409, "This agreement was already sent.");
  const signers = loadSigners(db, sourceId);
  if (signers.length === 0) throw new AgreementError(400, "Add at least one signer first.");
  const today = businessToday(loadReportBusinessInfo(db));
  if (row.expiresOn && row.expiresOn < today)
    throw new AgreementError(400, "The sign-by date has passed. Pick a later date.");
  if (row.onSignedSendInvoice && !row.invoiceSourceId)
    throw new AgreementError(400, "Pick the invoice to send when the agreement is signed.");
  if (row.onSignedActivateRecurring && !row.recurringProfileSourceId)
    throw new AgreementError(400, "Pick the recurring template to activate when it's signed.");
  const rendered = renderAgreement(db, row, today);
  if (rendered.unknown.length)
    throw new AgreementError(
      400,
      `Unknown merge field${rendered.unknown.length === 1 ? "" : "s"}: ${rendered.unknown.map((k) => `{{${k}}}`).join(", ")}`,
    );
  if (!rendered.html.trim()) throw new AgreementError(400, "Write the agreement first.");
  requireEmail(deps);

  const contentHash = await computeContentHash(deps, {
    title: rendered.title,
    contentHtml: rendered.html,
  });
  const sentAt = nowIso();
  setAgreement(db, sourceId, {
    status: "sent",
    title: rendered.title,
    contentHtml: rendered.html,
    contentHash,
    sentAt,
    language: agreementLanguage(db, row),
  });
  addEvent(db, {
    agreementSourceId: sourceId,
    action: "frozen",
    actor: actor.name,
    contentHash,
  });
  for (const s of signers)
    setSigner(db, s.sourceId, { status: row.signingOrder ? "waiting" : "pending" });
  const sent = requireAgreement(db, sourceId);
  const first = row.signingOrder ? signers.slice(0, 1) : signers;
  let delivered = 0;
  for (const s of first) if (await inviteSigner(deps, sent, s)) delivered++;
  deps.recordEvent("agreements.sent", "agreements", {
    userSourceId: actor.userSourceId ?? null,
    sourceId,
    agreementNumber: row.agreementNumber,
    clientSourceId: row.clientSourceId,
    signers: signers.length,
    contentHash,
  });
  return { agreement: requireAgreement(db, sourceId), delivered, emailed: first.length };
}

/** The signers whose turn it is (all unsigned ones, or the next in order). */
function currentSigners(row: AgreementRow, signers: SignerRow[]): SignerRow[] {
  const open = signers.filter((s) => s.status !== "signed");
  if (!row.signingOrder) return open;
  return open.slice(0, 1);
}

/** Emails a reminder to the signers whose turn it is (by hand from the app, or the alarm). */
export async function remindSigners(
  deps: AgreementDeps,
  sourceId: string,
  actor: Actor | null,
  opts: { signerSourceId?: string | null; automatic?: boolean; now?: Date } = {},
) {
  const row = requireAgreement(deps.db, sourceId);
  if (row.status !== "sent")
    throw new AgreementError(409, "Only a sent agreement can be reminded.");
  if (!opts.automatic) requireEmail(deps);
  const due = currentSigners(row, loadSigners(deps.db, sourceId)).filter(
    (s) =>
      (s.status === "sent" || s.status === "viewed") &&
      (!opts.signerSourceId || s.sourceId === opts.signerSourceId),
  );
  let reminded = 0;
  for (const s of due) {
    const ok = await emailSigner(deps, row, s, "reminder");
    setSigner(deps.db, s.sourceId, {
      remindedAt: (opts.now ?? new Date()).toISOString(),
      reminderCount: s.reminderCount + 1,
    });
    addEvent(deps.db, {
      agreementSourceId: sourceId,
      signerSourceId: s.sourceId,
      action: ok ? "reminded" : "remind_failed",
      actor: actor?.name ?? "System",
      email: s.email,
    });
    if (ok) reminded++;
  }
  deps.recordEvent("agreements.reminded", "agreements", {
    userSourceId: actor?.userSourceId ?? null,
    sourceId,
    reminded,
    automatic: Boolean(opts.automatic),
  });
  return { reminded };
}

export async function voidAgreement(
  deps: AgreementDeps,
  sourceId: string,
  actor: Actor,
  reason: string | null,
) {
  const row = requireAgreement(deps.db, sourceId);
  if (row.status !== "sent" && row.status !== "awaiting_countersign")
    throw new AgreementError(409, "Only an agreement out for signature can be voided.");
  const cleanReason = reason
    ? reason
        .replaceAll(/[\u0000-\u001f]/g, " ")
        .trim()
        .slice(0, 500)
    : null;
  setAgreement(deps.db, sourceId, {
    status: "voided",
    voidedAt: nowIso(),
    voidReason: cleanReason,
  });
  addEvent(deps.db, {
    agreementSourceId: sourceId,
    action: "voided",
    actor: actor.name,
    detail: cleanReason,
  });
  const voided = requireAgreement(deps.db, sourceId);
  for (const s of loadSigners(deps.db, sourceId)) {
    if (s.status === "pending" || s.status === "waiting") continue;
    await emailSigner(deps, voided, s, "voided");
  }
  deps.recordEvent("agreements.voided", "agreements", {
    userSourceId: actor.userSourceId ?? null,
    sourceId,
    reason: cleanReason,
  });
  return voided;
}

// ---------------------------------------------------------------------------
// Signers (public, through their link)
// ---------------------------------------------------------------------------

export function signerForToken(deps: AgreementDeps, token: string) {
  const signerId = resolvePublicToken(deps.sqlite, "agreement_signer", token);
  if (!signerId) throw new AgreementError(404, "Agreement not found");
  const signer = deps.db
    .select()
    .from(agreementSigners)
    .where(eq(agreementSigners.sourceId, signerId))
    .get();
  const row = signer ? loadAgreement(deps.db, signer.agreementSourceId) : undefined;
  if (!signer || !row || row.status === "draft")
    throw new AgreementError(404, "Agreement not found");
  return { signer, row };
}

/** Expires an agreement whose sign-by date passed (also done by the alarm). Returns the row. */
function expireIfDue(deps: AgreementDeps, row: AgreementRow): AgreementRow {
  if (row.status !== "sent" || !row.expiresOn) return row;
  const today = businessToday(loadReportBusinessInfo(deps.db));
  if (row.expiresOn >= today) return row;
  setAgreement(deps.db, row.sourceId, { status: "expired", expiredAt: nowIso() });
  addEvent(deps.db, { agreementSourceId: row.sourceId, action: "expired", actor: "System" });
  deps.recordEvent("agreements.expired", "agreements", { sourceId: row.sourceId });
  return requireAgreement(deps.db, row.sourceId);
}

/** Whether it's this signer's turn: unsigned, and with a signing order, everyone before signed. */
function isTurn(row: AgreementRow, signers: SignerRow[], signer: SignerRow) {
  if (signer.status === "signed" || signer.status === "declined") return false;
  if (!row.signingOrder) return true;
  return signers.filter((s) => s.position < signer.position).every((s) => s.status === "signed");
}

/** What the signing page shows. */
export async function publicAgreement(deps: AgreementDeps, token: string) {
  const found = signerForToken(deps, token);
  const row = expireIfDue(deps, found.row);
  const signers = loadSigners(deps.db, row.sourceId);
  const me = signers.find((s) => s.sourceId === found.signer.sourceId)!;
  const profile = getBusinessProfile(deps.db);
  const client = row.clientSourceId
    ? deps.db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  const intact = await contentIntact(deps, row);
  const countersign = isRecord(row.countersignJson) ? row.countersignJson : null;
  return {
    agreement: {
      number: row.agreementNumber,
      title: row.title,
      contentHtml: row.contentHtml ?? "",
      contentHash: row.contentHash,
      status: row.status as AgreementStatus,
      effectiveDate: row.effectiveDate,
      expiresOn: row.expiresOn,
      completedAt: row.completedAt,
      signingOrder: row.signingOrder,
      requiresCountersign: row.requiresCountersign,
      language: agreementLanguage(deps.db, row),
      locale: localeFor(deps.db, row),
      clientName: clientName(client) || null,
      intact,
      hasSignedPdf: Boolean(row.signedPdfKey),
      countersignedBy: countersign ? String(countersign.name ?? "") : null,
    },
    business: {
      name: profile.name,
      email: profile.email,
      phone: profile.phone,
      address: [profile.address1, profile.city, profile.country].filter(Boolean).join(", "),
    },
    signers: signers.map((s) => ({
      position: s.position,
      name: s.name,
      status: s.status as SignerStatus,
      signedAt: s.signedAt,
      isYou: s.sourceId === me.sourceId,
    })),
    you: {
      name: me.name,
      status: me.status as SignerStatus,
      signedAt: me.signedAt,
      canSign: row.status === "sent" && intact && isTurn(row, signers, me),
      yourTurn: isTurn(row, signers, me),
    },
  };
}

/** The signer opened their link: noted once in the audit trail. */
export function markViewed(deps: AgreementDeps, token: string, req: RequestInfo) {
  const { signer, row } = signerForToken(deps, token);
  if (signer.viewedAt || row.status !== "sent") return;
  setSigner(deps.db, signer.sourceId, {
    viewedAt: nowIso(),
    status: signer.status === "sent" ? "viewed" : signer.status,
  });
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: signer.sourceId,
    action: "viewed",
    actor: signer.name,
    email: signer.email,
    ip: req.ip,
    userAgent: req.userAgent,
  });
  deps.recordEvent("agreements.viewed", "public-portal", {
    sourceId: row.sourceId,
    signer: signer.name,
  });
}

/** Refuses to sign a changed agreement, or one signed as other text than what was shown. */
async function assertSignable(deps: AgreementDeps, row: AgreementRow, shownHash: unknown) {
  if (!(await contentIntact(deps, row)))
    throw new AgreementError(
      409,
      "This agreement changed after it was sent, so it can't be signed.",
      "content_changed",
    );
  if (typeof shownHash === "string" && shownHash && shownHash !== row.contentHash)
    throw new AgreementError(
      409,
      "This agreement changed after it was sent, so it can't be signed.",
      "content_changed",
    );
}

export async function signAsSigner(
  deps: AgreementDeps,
  token: string,
  input: { signature: unknown; consent?: unknown; contentHash?: unknown },
  req: RequestInfo,
) {
  const found = signerForToken(deps, token);
  const row = expireIfDue(deps, found.row);
  if (row.status !== "sent")
    throw new AgreementError(409, "This agreement can no longer be signed.", row.status);
  const signers = loadSigners(deps.db, row.sourceId);
  const signer = signers.find((s) => s.sourceId === found.signer.sourceId)!;
  if (signer.status === "signed") throw new AgreementError(409, "You already signed it.", "signed");
  if (!isTurn(row, signers, signer))
    throw new AgreementError(409, "Another signer signs first.", "not_your_turn");
  if (input.consent !== true)
    throw new AgreementError(400, "Agree to sign electronically first.", "consent_required");
  const checked = checkSignature(input.signature);
  if (!checked.ok) throw new AgreementError(400, checked.error, "signature_invalid");
  await assertSignable(deps, row, input.contentHash);

  const signedAt = nowIso();
  setSigner(deps.db, signer.sourceId, {
    status: "signed",
    signatureJson: checked.signature,
    signedAt,
    ip: req.ip,
    userAgent: req.userAgent ? req.userAgent.slice(0, 300) : null,
    viewedAt: signer.viewedAt ?? signedAt,
  });
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: signer.sourceId,
    action: "signed",
    actor: checked.signature.text,
    email: signer.email,
    ip: req.ip,
    userAgent: req.userAgent,
    detail: checked.signature.type,
    contentHash: row.contentHash,
  });
  deps.recordEvent("agreements.signed", "public-portal", {
    sourceId: row.sourceId,
    agreementNumber: row.agreementNumber,
    clientSourceId: row.clientSourceId,
    signerSourceId: signer.sourceId,
    signer: checked.signature.text,
    signatureType: checked.signature.type,
  });
  await advance(deps, row.sourceId);
  return { signedAt };
}

/** After a signature: emails the next signer in order, or moves on when everyone signed. */
async function advance(deps: AgreementDeps, sourceId: string) {
  const row = requireAgreement(deps.db, sourceId);
  const signers = loadSigners(deps.db, sourceId);
  const open = signers.filter((s) => s.status !== "signed");
  if (open.length > 0) {
    const next = open[0];
    if (row.signingOrder && next.status === "waiting") await inviteSigner(deps, row, next);
    return;
  }
  if (row.requiresCountersign) {
    setAgreement(deps.db, sourceId, { status: "awaiting_countersign" });
    addEvent(deps.db, { agreementSourceId: sourceId, action: "awaiting_countersign" });
    deps.recordEvent("agreements.awaiting_countersign", "agreements", {
      sourceId,
      agreementNumber: row.agreementNumber,
      clientSourceId: row.clientSourceId,
    });
    return;
  }
  await completeAgreement(deps, sourceId);
}

export async function declineAsSigner(
  deps: AgreementDeps,
  token: string,
  reason: unknown,
  req: RequestInfo,
) {
  const found = signerForToken(deps, token);
  const row = expireIfDue(deps, found.row);
  if (row.status !== "sent")
    throw new AgreementError(409, "This agreement can no longer be declined.");
  if (found.signer.status === "signed") throw new AgreementError(409, "You already signed it.");
  const why =
    typeof reason === "string"
      ? reason
          .replaceAll(/[\u0000-\u0008\u000b-\u001f]/g, " ")
          .trim()
          .slice(0, 1000)
      : "";
  const at = nowIso();
  setSigner(deps.db, found.signer.sourceId, {
    status: "declined",
    declineReason: why || null,
    ip: req.ip,
    userAgent: req.userAgent ? req.userAgent.slice(0, 300) : null,
  });
  setAgreement(deps.db, row.sourceId, { status: "declined", declinedAt: at });
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: found.signer.sourceId,
    action: "declined",
    actor: found.signer.name,
    email: found.signer.email,
    ip: req.ip,
    userAgent: req.userAgent,
    detail: why || null,
  });
  deps.recordEvent("agreements.declined", "public-portal", {
    sourceId: row.sourceId,
    agreementNumber: row.agreementNumber,
    clientSourceId: row.clientSourceId,
    signerSourceId: found.signer.sourceId,
    signer: found.signer.name,
    reason: why || null,
  });
}

// ---------------------------------------------------------------------------
// Countersigning and completing
// ---------------------------------------------------------------------------

export async function countersign(
  deps: AgreementDeps,
  sourceId: string,
  actor: Actor,
  input: { signature: unknown; consent?: unknown; contentHash?: unknown },
  req: RequestInfo,
) {
  const row = requireAgreement(deps.db, sourceId);
  if (row.status !== "awaiting_countersign")
    throw new AgreementError(409, "This agreement isn't waiting for a countersignature.");
  if (input.consent !== true)
    throw new AgreementError(400, "Agree to sign electronically first.", "consent_required");
  const checked = checkSignature(input.signature);
  if (!checked.ok) throw new AgreementError(400, checked.error, "signature_invalid");
  await assertSignable(deps, row, input.contentHash);
  const signedAt = nowIso();
  setAgreement(deps.db, sourceId, {
    countersignJson: {
      name: checked.signature.text,
      signature: checked.signature,
      userSourceId: actor.userSourceId ?? null,
      email: actor.email ?? null,
      signedAt,
      ip: req.ip,
      userAgent: req.userAgent ? req.userAgent.slice(0, 300) : null,
    },
  });
  addEvent(deps.db, {
    agreementSourceId: sourceId,
    action: "countersigned",
    actor: checked.signature.text,
    email: actor.email ?? null,
    ip: req.ip,
    userAgent: req.userAgent,
    detail: checked.signature.type,
    contentHash: row.contentHash,
  });
  deps.recordEvent("agreements.countersigned", "agreements", {
    userSourceId: actor.userSourceId ?? null,
    sourceId,
  });
  await completeAgreement(deps, sourceId);
  return requireAgreement(deps.db, sourceId);
}

export function signedPdfKey(sourceId: string) {
  return `agreements/${sourceId}/signed.pdf`;
}

/** The audit trail as lines for the PDF and the app, in the agreement's language. */
export function auditTrail(
  db: DatabaseClient,
  row: AgreementRow,
  t: AgreementTranslate = agreementTranslator(agreementLanguage(db, row)),
) {
  const method = (d: string | null) => (d === "drawn" ? t("methodDrawn") : t("methodTyped"));
  const lines: Array<{ at: string; text: string; details: string }> = [];
  for (const ev of loadEvents(db, row.sourceId)) {
    const name = ev.actor ?? "";
    const email = ev.email ?? "";
    let text: string | null = null;
    switch (ev.action) {
      case "created":
        text = t("eventCreated", { name });
        break;
      case "sent":
        text = t("eventSent", { name, email });
        break;
      case "viewed":
        text = t("eventViewed", { name });
        break;
      case "signed":
        text = t("eventSigned", { name, method: method(ev.detail) });
        break;
      case "declined":
        text = t("eventDeclined", { name });
        break;
      case "reminded":
        text = t("eventReminded", { email });
        break;
      case "countersigned":
        text = t("eventCountersigned", { name, method: method(ev.detail) });
        break;
      case "completed":
        text = t("eventCompleted");
        break;
      case "voided":
        text = t("eventVoided", { name });
        break;
      case "expired":
        text = t("eventExpired");
        break;
      default:
        text = null;
    }
    if (!text) continue;
    const details = [ev.ip ? `IP ${ev.ip}` : "", ev.userAgent ?? ""].filter(Boolean).join(" · ");
    lines.push({ at: ev.createdAt, text, details });
  }
  return lines;
}

async function pdfSignature(
  s: { name: string; email?: string | null; signedAt: string | null },
  signature: StoredSignature | null,
): Promise<AgreementPdfSignature> {
  const bytes = signature?.type === "drawn" ? signatureImageBytes(signature.image) : null;
  return {
    name: s.name,
    email: s.email ?? null,
    signedAt: s.signedAt,
    type: signature?.type ?? null,
    text: signature?.text ?? null,
    image: bytes ? await pdfImageFrom(bytes).catch(() => null) : null,
  };
}

function storedSignature(v: unknown): StoredSignature | null {
  if (!isRecord(v)) return null;
  const type = v.type === "drawn" ? "drawn" : v.type === "typed" ? "typed" : null;
  if (!type) return null;
  return {
    type,
    text: String(v.text ?? ""),
    ...(typeof v.image === "string" ? { image: v.image } : {}),
  };
}

/** The agreement as a PDF (signed or not yet): text, signatures so far, audit trail. */
export async function renderAgreementPdf(
  deps: Pick<AgreementDeps, "db" | "storage">,
  row: AgreementRow,
) {
  const { db } = deps;
  const signers = loadSigners(db, row.sourceId);
  const client = row.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  const cs = isRecord(row.countersignJson) ? row.countersignJson : null;
  const rendered =
    row.contentHtml !== null
      ? { title: row.title, html: row.contentHtml }
      : renderAgreement(db, row);
  const bytes = generateAgreementPdfBuffer(
    db,
    {
      sourceId: row.sourceId,
      number: row.agreementNumber,
      title: rendered.title,
      contentHtml: rendered.html,
      contentHash: row.contentHash,
      language: agreementLanguage(db, row),
      clientName: clientName(client) || null,
      effectiveDate: row.effectiveDate,
      signers: await Promise.all(
        signers.map((s) => pdfSignature(s, storedSignature(s.signatureJson))),
      ),
      countersign: cs
        ? await pdfSignature(
            {
              name: String(cs.name ?? ""),
              email: typeof cs.email === "string" ? cs.email : null,
              signedAt: String(cs.signedAt ?? ""),
            },
            storedSignature(cs.signature),
          )
        : null,
      events: auditTrail(db, row),
      images: await loadAgreementPdfImages(db, deps.storage, rendered.html),
    },
    { logo: await loadDocumentLogo(db, deps.storage).catch(() => null) },
  );
  if (!bytes) throw new AgreementError(500, "The PDF couldn't be made.");
  return new Uint8Array(bytes);
}

export function pdfFilename(row: AgreementRow, signed: boolean) {
  const base = `Agreement-${row.agreementNumber}`.replaceAll(/[^A-Za-z0-9-]/g, "");
  return `${base}${signed ? "-signed" : ""}.pdf`;
}

/**
 * Everyone signed: renders and stores the signed PDF with its SHA-256, emails it to every signer,
 * and runs the "when signed" action.
 */
export async function completeAgreement(deps: AgreementDeps, sourceId: string) {
  const { db } = deps;
  const completedAt = nowIso();
  setAgreement(db, sourceId, { status: "completed", completedAt });
  addEvent(db, { agreementSourceId: sourceId, action: "completed", actor: "System" });
  const row = requireAgreement(db, sourceId);
  const bytes = await renderAgreementPdf(deps, row);
  const key = signedPdfKey(sourceId);
  await deps.storage.put(key, bytes, "application/pdf");
  const pdfHash = await sha256Hex(bytes);
  setAgreement(db, sourceId, { signedPdfKey: key, signedPdfHash: pdfHash });
  const done = requireAgreement(db, sourceId);
  for (const s of loadSigners(db, sourceId))
    await emailSigner(deps, done, s, "completed", {
      filename: pdfFilename(done, true),
      bytes,
    });
  const result = await runOnSignedActions(deps, done);
  setAgreement(db, sourceId, { onSignedResult: result });
  deps.recordEvent("agreements.completed", "agreements", {
    sourceId,
    agreementNumber: done.agreementNumber,
    clientSourceId: done.clientSourceId,
    signedPdfHash: pdfHash,
    onSigned: result,
  });
}

/** "When signed": send the linked invoice, or activate the linked recurring template. */
async function runOnSignedActions(deps: AgreementDeps, row: AgreementRow) {
  const out: Record<string, unknown> = {};
  if (row.onSignedSendInvoice && row.invoiceSourceId) {
    const inv = deps.db
      .select()
      .from(invoices)
      .where(eq(invoices.sourceId, row.invoiceSourceId))
      .get();
    const draft = inv
      ? [inv.status, inv.v3Status, inv.displayStatus].some(
          (s) => String(s ?? "").toLowerCase() === "draft",
        )
      : false;
    if (!inv) out.invoice = { ok: false, error: "The invoice no longer exists." };
    else if (!draft) out.invoice = { ok: false, error: "The invoice was already sent." };
    else {
      try {
        await sendEmail(deps.db, {
          entityType: "invoice",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          attachPdf: true,
        });
        await executeResourceAction(deps.db, "invoices", inv.sourceId, "mark_sent", {});
        out.invoice = { ok: true, invoiceSourceId: inv.sourceId };
        deps.recordEvent("agreements.invoice_sent", "agreements", {
          sourceId: row.sourceId,
          invoiceSourceId: inv.sourceId,
        });
      } catch (err) {
        out.invoice = {
          ok: false,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        };
      }
    }
  }
  if (row.onSignedActivateRecurring && row.recurringProfileSourceId) {
    const before = deps.db
      .select()
      .from(recurringProfiles)
      .where(eq(recurringProfiles.sourceId, row.recurringProfileSourceId))
      .get();
    if (!before || Number(before.visibilityState ?? 0) === 1)
      out.recurring = { ok: false, error: "The recurring template no longer exists." };
    else {
      try {
        updateTypedResource(deps.db, "recurringProfiles", before.sourceId, { status: "active" });
        resumeTemplateSchedule(deps.db, before.sourceId, before);
        out.recurring = { ok: true, recurringProfileSourceId: before.sourceId };
        deps.recordEvent("agreements.recurring_activated", "agreements", {
          sourceId: row.sourceId,
          recurringProfileSourceId: before.sourceId,
        });
      } catch (err) {
        out.recurring = {
          ok: false,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        };
      }
    }
  }
  return out;
}

/**
 * The signed PDF from storage, checked against the SHA-256 taken when it was made: a stored file
 * that changed is refused. A missing one is made again (the same signatures and trail).
 */
export async function signedPdf(deps: AgreementDeps, row: AgreementRow): Promise<Uint8Array> {
  if (row.status !== "completed" || !row.signedPdfKey || !row.signedPdfHash)
    throw new AgreementError(404, "This agreement hasn't been signed by everyone yet.");
  const stored = await deps.storage.get(row.signedPdfKey);
  if (!stored) {
    const bytes = await renderAgreementPdf(deps, row);
    await deps.storage.put(row.signedPdfKey, bytes, "application/pdf");
    setAgreement(deps.db, row.sourceId, { signedPdfHash: await sha256Hex(bytes) });
    return bytes;
  }
  const bytes =
    stored.body instanceof Uint8Array
      ? stored.body
      : new Uint8Array(await new Response(stored.body).arrayBuffer());
  if ((await sha256Hex(bytes)) !== row.signedPdfHash)
    throw new AgreementError(
      409,
      "The stored signed PDF doesn't match its fingerprint, so it isn't served.",
      "pdf_changed",
    );
  return bytes;
}

// ---------------------------------------------------------------------------
// Background: expiry and reminders (the Durable Object alarm)
// ---------------------------------------------------------------------------

function reminderDueAt(row: AgreementRow, s: SignerRow): number | null {
  if (!row.reminderDays || s.reminderCount >= MAX_AUTO_REMINDERS) return null;
  const last = Date.parse(s.remindedAt ?? s.sentAt ?? "");
  return Number.isFinite(last) ? last + row.reminderDays * DAY_MS : null;
}

function expiryAt(row: AgreementRow): number | null {
  if (!row.expiresOn) return null;
  // The day after the sign-by date (UTC midnight; the step checks the business's day).
  const t = Date.parse(`${row.expiresOn}T00:00:00Z`);
  return Number.isFinite(t) ? t + DAY_MS : null;
}

/** When the next expiry or reminder is due (epoch ms), or null. */
export function agreementsPendingAt(db: DatabaseClient): number | null {
  const open = db
    .select()
    .from(agreements)
    .where(and(eq(agreements.status, "sent"), isNull(agreements.deletedAt)))
    .all();
  if (open.length === 0) return null;
  let next: number | null = null;
  const consider = (t: number | null) => {
    if (t !== null && (next === null || t < next)) next = t;
  };
  const signers = db
    .select()
    .from(agreementSigners)
    .where(
      inArray(
        agreementSigners.agreementSourceId,
        open.map((r) => r.sourceId),
      ),
    )
    .all();
  for (const row of open) {
    consider(expiryAt(row));
    for (const s of currentSigners(
      row,
      signers
        .filter((x) => x.agreementSourceId === row.sourceId)
        .sort((a, b) => a.position - b.position),
    ))
      if (s.status === "sent" || s.status === "viewed") consider(reminderDueAt(row, s));
  }
  return next;
}

/** Expires agreements past their sign-by date and emails due reminders. Never throws. */
export async function runAgreementsStep(
  deps: AgreementDeps,
  now: Date = new Date(),
): Promise<number | null> {
  try {
    const open = deps.db
      .select()
      .from(agreements)
      .where(and(eq(agreements.status, "sent"), isNull(agreements.deletedAt)))
      .all();
    for (const row of open) {
      const current = expireIfDue(deps, row);
      if (current.status !== "sent" || !current.reminderDays) continue;
      const due = currentSigners(current, loadSigners(deps.db, current.sourceId)).filter((s) => {
        const at = reminderDueAt(current, s);
        return (s.status === "sent" || s.status === "viewed") && at !== null && at <= now.getTime();
      });
      for (const s of due)
        await remindSigners(deps, current.sourceId, null, {
          signerSourceId: s.sourceId,
          automatic: true,
          now,
        }).catch((err) => console.warn(`[${APP_NAME}] Agreement reminder failed`, err));
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Agreements step failed`, err);
  }
  try {
    return agreementsPendingAt(deps.db);
  } catch {
    return null;
  }
}
