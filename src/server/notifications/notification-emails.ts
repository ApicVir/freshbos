/**
 * Notification emails, matching FreshBooks: the owner hears about online payments, failed automatic
 * charges, accepted estimates and recurring invoices; clients get a receipt when they pay.
 *
 * Reliable delivery without slowing down or failing the action that caused it:
 * - `queueNotificationEmails` runs inside `recordEvent` (src/server/app-context.ts), in the same
 *   transaction as the event. It writes the finished message to the `notification_emails` outbox
 *   under a dedupe key, so a retried Stripe webhook or alarm queues nothing new. It never throws.
 * - `deliverNotificationEmails` runs from the Durable Object alarm and sends what is queued through
 *   `sendEmail` (so every message lands in Sent Emails). A message is marked "sending" before it goes
 *   out and is never sent twice: if the alarm dies mid-send it is marked failed, not resent. Delivery
 *   errors are retried a few times with backoff.
 *
 * Nothing is queued while email isn't set up, or when the setting for that notification is off
 * (Settings → Notifications, the `notifications` settings section).
 *
 * Owner notifications also go to the owners' subscribed devices as push notifications (./push.ts),
 * queued here in the same way. Push follows each event's switch but not "all email notifications",
 * and needs no email setup.
 */
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import {
  clients,
  documentComments,
  estimates,
  invoices,
  notificationEmails,
  payments,
  projects,
  retainers,
} from "../../db/schema";
import { documentTranslator } from "../../shared/document-i18n";
import { clientDocumentLocale } from "../document-locale";
import { APP_NAME } from "../../shared/app-info";
import { getOrCreatePublicToken } from "../services/auth-store";
import { listTeamMembers } from "../services/auth-service";
import {
  EmailDeliveryError,
  isEmailConfigured,
  parseAddress,
  sendEmail,
} from "../services/email-service";
import { formatMoney, getBusinessProfile, readSettings } from "../settings-store";
import { hasPushSubscriptions, queueOwnerPushes } from "./push";
import type { OwnerPush } from "./push";

/** Settings → Notifications. Stored in the `notifications` settings section. */
export type NotificationSettings = {
  enabled: boolean;
  invoicePaid: boolean;
  paymentFailed: boolean;
  estimateAccepted: boolean;
  recurringInvoiceSent: boolean;
  invoiceDeliveryFailed: boolean;
  invoiceViewed: boolean;
  clientComment: boolean;
  clientPaymentReceipt: boolean;
  /** Email the client when an automatic payment fails (and when it will be tried again). */
  clientPaymentFailed: boolean;
};

/** Owner notifications: each is also behind the `enabled` master switch. */
type OwnerSetting = Exclude<
  keyof NotificationSettings,
  "enabled" | "clientPaymentReceipt" | "clientPaymentFailed"
>;

export const MAX_ATTEMPTS = 3;
/** First retry after a delivery error; doubles for each further attempt. */
const RETRY_BASE_MS = 5 * 60 * 1000;
/** A message still "sending" after this long was cut off (the alarm died): it is not resent. */
const STUCK_SENDING_MS = 10 * 60 * 1000;
/** Messages sent per alarm run; the rest wait for the next run, which is scheduled right away. */
const BATCH = 20;

type Deps = { db: DatabaseClient; sqlite: SqliteDatabase; appUrl?: string | null };

type QueuedEmail = {
  dedupeKey: string;
  kind: string;
  recipient: "owner" | "client";
  toEmail: string;
  clientSourceId?: string | null;
  entityType?: string | null;
  entitySourceId?: string | null;
  subject: string;
  body: string;
};

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());

export function readNotificationSettings(db: DatabaseClient): NotificationSettings {
  const all = readSettings(db) as Record<string, unknown>;
  const n = isRecord(all.notifications) ? all.notifications : {};
  const on = (key: keyof NotificationSettings, fallback: boolean) =>
    typeof n[key] === "boolean" ? (n[key] as boolean) : fallback;
  return {
    enabled: on("enabled", true),
    invoicePaid: on("invoicePaid", true),
    paymentFailed: on("paymentFailed", true),
    estimateAccepted: on("estimateAccepted", true),
    recurringInvoiceSent: on("recurringInvoiceSent", true),
    invoiceDeliveryFailed: on("invoiceDeliveryFailed", true),
    invoiceViewed: on("invoiceViewed", false),
    clientComment: on("clientComment", true),
    clientPaymentReceipt: on("clientPaymentReceipt", true),
    clientPaymentFailed: on("clientPaymentFailed", true),
  };
}

// ---------------------------------------------------------------------------
// Queueing (inside recordEvent)
// ---------------------------------------------------------------------------

/** The events that can send a notification email. Everything else is ignored cheaply. */
const NOTIFYING_EVENTS = new Set([
  "invoice.paid",
  "checkout_link.paid",
  "payments.create",
  "invoice.autobill_failed",
  "invoice.autobill_retrying",
  "estimate.accepted",
  "recurring.invoice_sent",
  "recurring.send_failed",
  "invoice.viewed",
  "document.comment_added",
  "project.client_file_added",
]);

/**
 * Queues the notification emails an event calls for. Called by `recordEvent` for every event; never
 * throws, so a problem here can't undo or fail the action that recorded the event.
 */
export function queueNotificationEmails(
  deps: Deps,
  type: string,
  payload: Record<string, unknown>,
): number {
  if (!NOTIFYING_EVENTS.has(type)) return 0;
  try {
    const emailOn = isEmailConfigured(deps.db);
    const pushOn = hasPushSubscriptions(deps.sqlite);
    if (!emailOn && !pushOn) return 0;
    const pushes: OwnerPush[] = [];
    const messages = buildMessages(deps, type, payload, pushes);
    let queued = pushOn ? queueOwnerPushes(deps, pushes) : 0;
    if (!emailOn) return queued;
    const now = new Date().toISOString();
    for (const m of messages) {
      const res = deps.sqlite
        .prepare(
          `INSERT OR IGNORE INTO notification_emails
            (dedupe_key, kind, recipient, to_email, client_source_id, entity_type, entity_source_id,
             subject, body, status, attempts, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          m.dedupeKey,
          m.kind,
          m.recipient,
          m.toEmail,
          m.clientSourceId ?? null,
          m.entityType ?? null,
          m.entitySourceId ?? null,
          m.subject.slice(0, 300),
          m.body,
          now,
          now,
          now,
        ) as { changes?: number };
      queued += res.changes ?? 0;
    }
    return queued;
  } catch (err) {
    console.error(`[${APP_NAME}] Couldn't queue the notification email for ${type}`, err);
    return 0;
  }
}

type Context = {
  deps: Deps;
  settings: NotificationSettings;
  businessName: string;
  signature: string;
  money: (amount: unknown, currency: unknown) => string;
  appLink: (path: string) => string | null;
  owners: Array<{ email: string; firstName: string }>;
  /** Owner notifications as push messages, collected while the emails are built. */
  pushes: OwnerPush[];
};

function contextFor(deps: Deps, pushes: OwnerPush[]): Context {
  const profile = getBusinessProfile(deps.db);
  const all = readSettings(deps.db) as Record<string, any>;
  const base = text(deps.appUrl).replace(/\/+$/, "");
  const owners = listTeamMembers(deps.db)
    .filter((m) => m.role === "owner" && m.status === "Active")
    .map((m) => ({ email: parseAddress(m.email) ?? "", firstName: m.firstName }))
    .filter((m) => m.email);
  // No owner account with an address (an import, a legacy install): the business address.
  const businessEmail = parseAddress(profile.email);
  if (!owners.length && businessEmail) owners.push({ email: businessEmail, firstName: "" });
  return {
    deps,
    settings: readNotificationSettings(deps.db),
    businessName: profile.name || APP_NAME,
    signature: text(all.emails?.emailSignature),
    money: (amount, currency) =>
      formatMoney(Number(amount) || 0, text(currency) || profile.currency, profile.locale),
    appLink: (path) => (base ? `${base}${path}` : null),
    owners,
    pushes,
  };
}

function clientName(
  client: typeof clients.$inferSelect | undefined,
  fallback?: string | null,
): string {
  return (
    text(client?.organization) ||
    [client?.firstName, client?.lastName].filter(Boolean).join(" ") ||
    text(fallback) ||
    "Your client"
  );
}

function loadInvoice(db: DatabaseClient, sourceId: unknown) {
  const id = text(sourceId);
  if (!id) return undefined;
  return db.select().from(invoices).where(eq(invoices.sourceId, id)).get();
}

function loadClient(db: DatabaseClient, sourceId: string | null | undefined) {
  if (!sourceId) return undefined;
  return db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
}

/**
 * Owner emails, one per active owner, when the master switch and the event's own switch are on.
 * The same notification is also collected as a push message (`push`: the in-app path and a one-line
 * summary) when the event's own switch is on.
 */
function toOwners(
  ctx: Context,
  setting: OwnerSetting,
  key: string,
  push: { path: string; summary: string },
  build: (owner: { firstName: string }) => Omit<QueuedEmail, "dedupeKey" | "recipient" | "toEmail">,
): QueuedEmail[] {
  if (!ctx.settings[setting]) return [];
  const emails = ctx.settings.enabled ? ctx.owners.map((owner) => build(owner)) : [];
  const sample = emails[0] ?? build({ firstName: "" });
  ctx.pushes.push({
    key,
    kind: sample.kind,
    title: sample.subject,
    body: push.summary,
    url: push.path,
  });
  return emails.map((email, i) => ({
    ...email,
    dedupeKey: `owner:${key}:${ctx.owners[i].email.toLowerCase()}`,
    recipient: "owner" as const,
    toEmail: ctx.owners[i].email,
  }));
}

function ownerBody(ctx: Context, owner: { firstName: string }, lines: string[], setting: string) {
  const settingsLink = ctx.appLink("/settings/notifications");
  return [
    owner.firstName ? `Hi ${owner.firstName},` : "Hi,",
    "",
    ...lines,
    "",
    "--",
    `${APP_NAME} for ${ctx.businessName}`,
    settingsLink
      ? `You're getting this email because "${setting}" is on in Settings → Notifications: ${settingsLink}`
      : `You're getting this email because "${setting}" is on in Settings → Notifications.`,
  ].join("\n");
}

function buildMessages(
  deps: Deps,
  type: string,
  p: Record<string, unknown>,
  pushes: OwnerPush[],
): QueuedEmail[] {
  const ctx = contextFor(deps, pushes);
  const { db } = deps;

  if (type === "invoice.paid" || type === "checkout_link.paid" || type === "payments.create") {
    return paymentMessages(ctx, type, p);
  }

  if (type === "invoice.autobill_failed" || type === "invoice.autobill_retrying") {
    return autoBillFailureMessages(ctx, type, p);
  }

  if (type === "estimate.accepted") {
    const id = text(p.estimateSourceId);
    const est = id ? db.select().from(estimates).where(eq(estimates.sourceId, id)).get() : null;
    if (!est) return [];
    const who = clientName(loadClient(db, est.clientSourceId), est.organization);
    const number = est.estimateNumber || est.sourceId;
    const link = ctx.appLink(`/estimates/${est.sourceId}`);
    const push = {
      path: `/estimates/${est.sourceId}`,
      summary: `${who} accepted estimate ${number} for ${ctx.money(est.amount, est.currencyCode)}.`,
    };
    return toOwners(
      ctx,
      "estimateAccepted",
      `estimate_accepted:${est.sourceId}`,
      push,
      (owner) => ({
        kind: "estimate_accepted",
        entityType: "notification",
        entitySourceId: est.sourceId,
        clientSourceId: est.clientSourceId,
        subject: `${who} has accepted Estimate ${number}`,
        body: ownerBody(
          ctx,
          owner,
          [
            `${who} accepted estimate ${number} for ${ctx.money(est.amount, est.currencyCode)}.`,
            ...(text(p.signatureName) ? [`Signed by: ${text(p.signatureName)}`] : []),
            ...(link ? ["", `View the estimate or convert it to an invoice: ${link}`] : []),
          ],
          "An estimate is accepted",
        ),
      }),
    );
  }

  if (type === "recurring.invoice_sent" || type === "recurring.send_failed") {
    const inv = loadInvoice(db, p.invoiceSourceId);
    if (!inv) return [];
    const client = loadClient(db, inv.clientSourceId);
    const who = clientName(client, inv.organization);
    const number = inv.invoiceNumber || inv.sourceId;
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    // Retainer periods (src/server/recurring/retainers.ts) record the same events with retainerSourceId.
    const retainerId = text(p.retainerSourceId);
    const retainer = retainerId
      ? db.select().from(retainers).where(eq(retainers.sourceId, retainerId)).get()
      : null;
    const origin = retainerId
      ? `for the retainer "${text(retainer?.title) || "Retainer"}"`
      : "from a recurring template";
    const path = `/invoices/${inv.sourceId}`;
    if (type === "recurring.invoice_sent") {
      const push = {
        path,
        summary: `Invoice ${number} for ${ctx.money(inv.amount, inv.currencyCode)} was emailed to ${who}.`,
      };
      return toOwners(
        ctx,
        "recurringInvoiceSent",
        `recurring_sent:${inv.sourceId}`,
        push,
        (owner) => ({
          kind: "recurring_invoice_sent",
          entityType: "notification",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          subject: `${retainerId ? "Retainer" : "Recurring"} Invoice (${number}) was sent to ${who}`,
          body: ownerBody(
            ctx,
            owner,
            [
              `Invoice ${number} for ${ctx.money(inv.amount, inv.currencyCode)} was created ${origin} and emailed to ${who}${client?.email ? ` (${client.email})` : ""}.`,
              ...(link ? ["", `View the invoice: ${link}`] : []),
            ],
            "A recurring invoice is sent",
          ),
        }),
      );
    }
    const push = {
      path,
      summary: `Invoice ${number} for ${who} couldn't be emailed. It's saved as a draft.`,
    };
    return toOwners(
      ctx,
      "invoiceDeliveryFailed",
      `delivery_failed:${inv.sourceId}`,
      push,
      (owner) => ({
        kind: "invoice_delivery_failed",
        entityType: "notification",
        entitySourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        subject: `Invoice ${number} delivery was unsuccessful`,
        body: ownerBody(
          ctx,
          owner,
          [
            `Invoice ${number} for ${who} was created ${origin}, but it couldn't be emailed to them.`,
            "",
            text(p.message) || "The email couldn't be delivered.",
            "",
            "The invoice is saved as a draft. Check the client's email address and send it again.",
            ...(link ? ["", `View the invoice: ${link}`] : []),
          ],
          "An invoice couldn't be delivered",
        ),
      }),
    );
  }

  if (type === "document.comment_added") return commentMessages(ctx, p);
  if (type === "project.client_file_added") return clientFileMessages(ctx, p);

  if (type === "invoice.viewed") {
    const inv = loadInvoice(db, p.invoiceSourceId);
    if (!inv) return [];
    const who = clientName(loadClient(db, inv.clientSourceId), inv.organization);
    const number = inv.invoiceNumber || inv.sourceId;
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    // The first view only: clients open an invoice many times.
    const push = {
      path: `/invoices/${inv.sourceId}`,
      summary: `${ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode)} outstanding.`,
    };
    return toOwners(ctx, "invoiceViewed", `invoice_viewed:${inv.sourceId}`, push, (owner) => ({
      kind: "invoice_viewed",
      entityType: "notification",
      entitySourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      subject: `${who} viewed invoice ${number}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who} opened invoice ${number} (${ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode)} outstanding).`,
          ...(link ? ["", `View the invoice: ${link}`] : []),
        ],
        "A client views an invoice",
      ),
    }));
  }
  return [];
}

/**
 * A new comment on an invoice or estimate: a client's goes to the owners (Settings → Notifications
 * → "A client comments"), the team's reply goes to the client, in the client's language.
 */
function commentMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db, sqlite } = ctx.deps;
  const id = text(p.commentSourceId);
  const comment = id
    ? db.select().from(documentComments).where(eq(documentComments.sourceId, id)).get()
    : undefined;
  if (!comment) return [];
  if (comment.entityType === "project") return projectCommentMessages(ctx, comment);
  const kind = comment.entityType === "estimate" ? "estimate" : "invoice";
  const doc =
    kind === "invoice"
      ? loadInvoice(db, comment.entitySourceId)
      : db.select().from(estimates).where(eq(estimates.sourceId, comment.entitySourceId)).get();
  if (!doc) return [];
  const client = loadClient(db, doc.clientSourceId);
  const number =
    (kind === "invoice"
      ? (doc as typeof invoices.$inferSelect).invoiceNumber
      : (doc as typeof estimates.$inferSelect).estimateNumber) || doc.sourceId;

  if (comment.authorType === "client") {
    const who = clientName(client, comment.authorName);
    const link = ctx.appLink(`/${kind}s/${doc.sourceId}`);
    const push = {
      path: `/${kind}s/${doc.sourceId}`,
      summary: comment.body.replaceAll(/\s+/g, " ").slice(0, 160),
    };
    return toOwners(ctx, "clientComment", `comment:${comment.sourceId}`, push, (owner) => ({
      kind: "client_comment",
      entityType: "notification",
      entitySourceId: doc.sourceId,
      clientSourceId: doc.clientSourceId,
      subject: `${who} commented on ${kind} ${number}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who}${comment.authorEmail ? ` (${comment.authorEmail})` : ""} wrote on ${kind} ${number}:`,
          "",
          ...comment.body.split("\n").map((line) => `> ${line}`),
          ...(link ? ["", `Reply from the ${kind}: ${link}`] : []),
        ],
        "A client comments on an invoice, estimate or project, or shares a project file",
      ),
    }));
  }

  // The team replied: tell the client.
  const clientEmail = parseAddress(text(client?.email));
  if (!clientEmail) return [];
  const t = documentTranslator(clientDocumentLocale(db, doc.clientSourceId).language);
  const docName = t(kind === "invoice" ? "invoice" : "estimate");
  const shareLink = ctx.appLink(
    `/view/${kind}/${getOrCreatePublicToken(sqlite, kind, doc.sourceId)}`,
  );
  const name = text(client?.firstName);
  return [
    {
      dedupeKey: `client:comment:${comment.sourceId}`,
      kind: "comment_reply",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: kind,
      entitySourceId: doc.sourceId,
      subject: t("commentEmailSubject", {
        business: ctx.businessName,
        document: docName,
        number,
      }),
      body: [
        name ? t("emailGreeting", { name }) : t("emailGreetingNoName"),
        "",
        t("commentEmailIntro", { business: ctx.businessName, document: docName, number }),
        "",
        comment.body,
        ...(shareLink ? ["", t("commentEmailView"), shareLink] : []),
        "",
        ctx.signature || ctx.businessName,
      ].join("\n"),
    },
  ];
}

/**
 * A new post in a project discussion: a client's goes to the owners (same setting as comments on
 * documents), the team's goes to the client when they're invited to the project, with a link to
 * their client account (FreshBooks emails clients when someone posts in a project discussion).
 */
function projectCommentMessages(
  ctx: Context,
  comment: typeof documentComments.$inferSelect,
): QueuedEmail[] {
  const { db } = ctx.deps;
  const project = db
    .select()
    .from(projects)
    .where(eq(projects.sourceId, comment.entitySourceId))
    .get();
  if (!project) return [];
  const title = project.title || project.sourceId;
  const client = loadClient(db, project.clientSourceId);

  if (comment.authorType === "client") {
    const who = clientName(client, comment.authorName);
    const link = ctx.appLink(`/projects/${project.sourceId}`);
    const push = {
      path: `/projects/${project.sourceId}`,
      summary: comment.body.replaceAll(/\s+/g, " ").slice(0, 160),
    };
    return toOwners(ctx, "clientComment", `comment:${comment.sourceId}`, push, (owner) => ({
      kind: "client_comment",
      entityType: "notification",
      entitySourceId: project.sourceId,
      clientSourceId: project.clientSourceId,
      subject: `${who} posted in project ${title}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who}${comment.authorEmail ? ` (${comment.authorEmail})` : ""} wrote in project ${title}:`,
          "",
          ...comment.body.split("\n").map((line) => `> ${line}`),
          ...(link ? ["", `Reply from the project: ${link}`] : []),
        ],
        "A client comments on an invoice, estimate or project, or shares a project file",
      ),
    }));
  }

  // The team posted: tell the client, if they were invited to the project.
  if (!project.clientAccess || project.internal) return [];
  const clientEmail = parseAddress(text(client?.email));
  if (!clientEmail) return [];
  const t = documentTranslator(clientDocumentLocale(db, project.clientSourceId).language);
  const portalLink = ctx.appLink("/portal");
  const name = text(client?.firstName);
  return [
    {
      dedupeKey: `client:comment:${comment.sourceId}`,
      kind: "comment_reply",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: "project",
      entitySourceId: project.sourceId,
      subject: t("projectCommentEmailSubject", { business: ctx.businessName, project: title }),
      body: [
        name ? t("emailGreeting", { name }) : t("emailGreetingNoName"),
        "",
        t("projectCommentEmailIntro", { business: ctx.businessName, project: title }),
        "",
        comment.body,
        ...(portalLink ? ["", t("projectCommentEmailView"), portalLink] : []),
        "",
        ctx.signature || ctx.businessName,
      ].join("\n"),
    },
  ];
}

/** An invited client shared a file on a project: tell the owners (same setting as comments). */
function clientFileMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const projectId = text(p.projectSourceId);
  const project = projectId
    ? db.select().from(projects).where(eq(projects.sourceId, projectId)).get()
    : undefined;
  if (!project) return [];
  const title = project.title || project.sourceId;
  const who = clientName(loadClient(db, project.clientSourceId), text(p.authorName));
  const filename = text(p.filename) || "a file";
  const link = ctx.appLink(`/projects/${project.sourceId}`);
  const push = { path: `/projects/${project.sourceId}`, summary: filename };
  return toOwners(ctx, "clientComment", `client_file:${text(p.fileSourceId)}`, push, (owner) => ({
    kind: "client_file",
    entityType: "notification",
    entitySourceId: project.sourceId,
    clientSourceId: project.clientSourceId,
    subject: `${who} shared a file in project ${title}`,
    body: ownerBody(
      ctx,
      owner,
      [
        `${who}${p.authorEmail ? ` (${text(p.authorEmail)})` : ""} shared ${filename} in project ${title}.`,
        ...(link ? ["", `See the project's files: ${link}`] : []),
      ],
      "A client comments on an invoice, estimate or project, or shares a project file",
    ),
  }));
}

/** Owner and client emails for a payment: online (Stripe) payments, or a recorded one the owner asked to send a receipt for. */
/**
 * A failed automatic charge (src/server/payments/saved-cards.ts), as FreshBooks emails it: the client
 * hears first ("Failed Payment to <business>"), with when it will be tried again; when the retry
 * fails too the invoice is declined, and the owner and the client are told. One email per attempt.
 */
function autoBillFailureMessages(
  ctx: Context,
  type: string,
  p: Record<string, unknown>,
): QueuedEmail[] {
  const { db, sqlite } = ctx.deps;
  const inv = loadInvoice(db, p.invoiceSourceId);
  if (!inv) return [];
  const client = loadClient(db, inv.clientSourceId);
  const who = clientName(client, inv.organization);
  const number = inv.invoiceNumber || inv.sourceId;
  const money = ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode);
  const attempt = Number(p.attempt) || 1;
  const bank = p.method === "bank";
  const methodName = text(p.card) || (bank ? "your saved bank account" : "your saved card");
  const reason = text(p.message);
  const retrying = type === "invoice.autobill_retrying";
  const out: QueuedEmail[] = [];

  if (!retrying) {
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    const push = {
      path: `/invoices/${inv.sourceId}`,
      summary: `The automatic ${bank ? "debit" : "charge"} of ${money} didn't go through.`,
    };
    out.push(
      ...toOwners(
        ctx,
        "paymentFailed",
        `autobill_failed:${inv.sourceId}${attempt > 1 ? `:${attempt}` : ""}`,
        push,
        (owner) => ({
          kind: "payment_failed",
          entityType: "notification",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          subject: `${who} has had an unsuccessful payment on invoice ${number}`,
          body: ownerBody(
            ctx,
            owner,
            [
              `The automatic ${bank ? "debit" : "charge"} for invoice ${number} (${money}) didn't go through${attempt > 1 ? `, and it won't be tried again automatically` : ""}.`,
              "",
              reason || "The saved card wasn't charged.",
              "",
              p.attempted === true
                ? "The invoice is declined and still unpaid. The client can pay it with the invoice's link, or use Retry payment on the invoice."
                : "The invoice is still unpaid. The client can pay it with the invoice's link.",
              ...(link ? ["", `View the invoice: ${link}`] : []),
            ],
            "An automatic payment fails",
          ),
        }),
      ),
    );
  }

  // The client hears about charges that were attempted (not "no card saved" or "Stripe is off").
  const clientEmail = parseAddress(text(client?.email));
  if (p.attempted === true && clientEmail && ctx.settings.clientPaymentFailed) {
    const portal = ctx.appLink("")
      ? ctx.appLink(`/view/invoice/${getOrCreatePublicToken(sqlite, "invoice", inv.sourceId)}`)
      : null;
    const retryDate = text(p.retryAt).slice(0, 10);
    out.push({
      dedupeKey: `client:autobill_${retrying ? "retrying" : "failed"}:${inv.sourceId}:${attempt}`,
      kind: "payment_failed_client",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: "invoice",
      entitySourceId: inv.sourceId,
      subject: `Failed Payment to ${ctx.businessName}`,
      body: [
        `Hi ${text(client?.firstName) || who},`,
        "",
        `Unfortunately, your payment of ${money} to ${ctx.businessName} for invoice ${number} was unsuccessful. We tried ${methodName}.`,
        ...(reason ? ["", `Reason: ${reason}`] : []),
        "",
        retrying
          ? `We'll try ${methodName} again within 24 hours${retryDate ? ` (${retryDate})` : ""}. To pay another way, or to use a different card or bank account, pay the invoice online.`
          : "Please pay the invoice online, with a different card or bank account if you need to.",
        ...(portal ? ["", `View and pay the invoice: ${portal}`] : []),
        "",
        ctx.signature || ctx.businessName,
      ].join("\n"),
    });
  }
  return out;
}

function paymentMessages(ctx: Context, type: string, p: Record<string, unknown>): QueuedEmail[] {
  const { db, sqlite } = ctx.deps;
  const online = type !== "payments.create";
  const paymentId = text(online ? p.paymentSourceId : p.sourceId);
  const payment = paymentId
    ? db.select().from(payments).where(eq(payments.sourceId, paymentId)).get()
    : undefined;
  if (!online) {
    // A payment recorded in Freshbos: the client is emailed only when "Send client a payment
    // notification email" was ticked, and the owner, who recorded it, isn't emailed.
    const raw = isRecord(payment?.rawJson) ? payment.rawJson : {};
    if (!payment || !(payment.sendClientNotification || raw.send_client_notification === true))
      return [];
  }
  const inv = loadInvoice(db, payment?.invoiceSourceId ?? p.invoiceSourceId);
  if (!inv) return [];
  const client = loadClient(db, inv.clientSourceId ?? payment?.clientSourceId);
  const who = clientName(client, inv.organization || text(p.customerName));
  const number = inv.invoiceNumber || inv.sourceId;
  const currency = payment?.currencyCode || text(p.currencyCode) || inv.currencyCode;
  const amount = ctx.money(payment?.amount ?? p.amount, currency);
  const outstandingNum = Number(inv.outstanding ?? 0);
  const balanceLine =
    outstandingNum > 0
      ? `Amount outstanding: ${ctx.money(outstandingNum, inv.currencyCode)}`
      : "The invoice is now paid in full.";
  const autoBill = p.autoBill === true;
  const bankDebit = p.autoBillMethod === "bank";
  // Stripe retries a webhook until it's acknowledged: the payment (or the event) keys the email.
  const key = `${paymentId || `${type}:${inv.sourceId}:${text(p.amount)}`}`;
  const out: QueuedEmail[] = [];

  // A card staff charged themselves (virtual terminal): only the client's receipt.
  if (online && p.virtualTerminal !== true) {
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    out.push(
      ...toOwners(
        ctx,
        "invoicePaid",
        `payment:${key}`,
        {
          path: `/invoices/${inv.sourceId}`,
          summary: `${autoBill ? (bankDebit ? "Bank account debited" : "Card charged") : "Paid online"}: ${amount}. ${balanceLine}`,
        },
        (owner) => ({
          kind: "payment_received",
          entityType: "notification",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          subject: `${who} has paid invoice ${number}`,
          body: ownerBody(
            ctx,
            owner,
            [
              autoBill
                ? `${who}'s saved ${bankDebit ? "bank account was debited" : "card was charged"} ${amount} for invoice ${number}.`
                : `${who} paid ${amount} online for invoice ${number}.`,
              balanceLine,
              ...(link ? ["", `View the invoice: ${link}`] : []),
            ],
            "An online payment is received",
          ),
        }),
      ),
    );
  }

  const clientEmail = parseAddress(text(client?.email));
  if (clientEmail && (!online || ctx.settings.clientPaymentReceipt)) {
    const portal = ctx.appLink("")
      ? ctx.appLink(`/view/invoice/${getOrCreatePublicToken(sqlite, "invoice", inv.sourceId)}`)
      : null;
    const greetingName = text(client?.firstName) || who;
    const date = payment?.date ? ` on ${payment.date}` : "";
    out.push({
      dedupeKey: `client:payment:${key}`,
      kind: "payment_receipt",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: "invoice",
      entitySourceId: inv.sourceId,
      subject: autoBill
        ? bankDebit
          ? `${ctx.businessName} debited your bank account for invoice ${number}`
          : `${ctx.businessName} charged your credit card for invoice ${number}`
        : `${ctx.businessName} has received your payment for invoice ${number}`,
      body: [
        `Hi ${greetingName},`,
        "",
        autoBill
          ? `Your saved ${bankDebit ? "bank account was debited" : "card was charged"} ${amount} for invoice ${number}${date}. Thank you!`
          : `Thank you for your payment of ${amount} for invoice ${number}${date}.`,
        balanceLine,
        ...(portal ? ["", `View the invoice: ${portal}`] : []),
        "",
        ctx.signature || ctx.businessName,
      ].join("\n"),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Delivery (Durable Object alarm)
// ---------------------------------------------------------------------------

/** When queued notification emails are next due (epoch ms), or null when there are none. */
export function notificationsPendingAt(db: DatabaseClient): number | null {
  const row = db
    .select({ at: notificationEmails.nextAttemptAt })
    .from(notificationEmails)
    .where(eq(notificationEmails.status, "pending"))
    .orderBy(asc(notificationEmails.nextAttemptAt))
    .limit(1)
    .get();
  if (!row) return null;
  const at = Date.parse(row.at ?? "");
  return Number.isFinite(at) ? at : Date.now();
}

export type DeliveryResult = { sent: number; failed: number; retrying: number; skipped: number };

/**
 * Sends the queued notification emails that are due. Returns when to run next (epoch ms) or null.
 * Never throws.
 */
export async function deliverNotificationEmails(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  opts: { now?: Date; onResult?: (r: DeliveryResult) => void } = {},
): Promise<number | null> {
  const { db } = deps;
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const result: DeliveryResult = { sent: 0, failed: 0, retrying: 0, skipped: 0 };
  try {
    // Cut off mid-send (the alarm died): the message may have gone out, so it isn't sent again.
    db.update(notificationEmails)
      .set({
        status: "failed",
        lastError: "Sending was interrupted, so it wasn't retried in case it was delivered.",
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(notificationEmails.status, "sending"),
          lte(
            notificationEmails.updatedAt,
            new Date(now.getTime() - STUCK_SENDING_MS).toISOString(),
          ),
        ),
      )
      .run();

    const due = db
      .select()
      .from(notificationEmails)
      .where(
        and(
          eq(notificationEmails.status, "pending"),
          lte(notificationEmails.nextAttemptAt, nowIso),
        ),
      )
      .orderBy(asc(notificationEmails.nextAttemptAt))
      .limit(BATCH)
      .all();

    for (const row of due) {
      const attempts = row.attempts + 1;
      // Claim it: an overlapping run that already took it finds it no longer pending.
      const claimed = deps.sqlite
        .prepare(
          "UPDATE notification_emails SET status = 'sending', attempts = ?, updated_at = ? WHERE dedupe_key = ? AND status = 'pending'",
        )
        .run(attempts, new Date().toISOString(), row.dedupeKey) as { changes?: number };
      if (!claimed.changes) continue;

      const finish = (values: Partial<typeof notificationEmails.$inferInsert>) =>
        db
          .update(notificationEmails)
          .set({ ...values, updatedAt: new Date().toISOString() })
          .where(eq(notificationEmails.dedupeKey, row.dedupeKey))
          .run();
      try {
        const sent = await sendEmail(db, {
          toEmail: row.toEmail,
          subject: row.subject,
          body: row.body,
          clientSourceId: row.clientSourceId,
          entityType: row.entityType,
          entitySourceId: row.entitySourceId,
          attachPdf: false,
        });
        finish({ status: "sent", sentEmailSourceId: sent.sourceId, lastError: null });
        result.sent++;
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
        if (err instanceof EmailDeliveryError && attempts < MAX_ATTEMPTS) {
          const retryAt = new Date(Date.now() + RETRY_BASE_MS * 2 ** (attempts - 1));
          finish({ status: "pending", nextAttemptAt: retryAt.toISOString(), lastError: message });
          result.retrying++;
        } else if (err instanceof EmailDeliveryError) {
          finish({ status: "failed", lastError: message });
          result.failed++;
        } else {
          // Email was switched off or the address is no good: retrying won't help.
          finish({ status: "skipped", lastError: message });
          result.skipped++;
        }
      }
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Sending notification emails failed`, err);
  }
  opts.onResult?.(result);
  try {
    return notificationsPendingAt(db);
  } catch {
    return null;
  }
}

/** Queued notification emails, newest first (tests and diagnostics). */
export function listNotificationEmails(db: DatabaseClient, statuses?: string[]) {
  const q = db.select().from(notificationEmails);
  return (statuses?.length ? q.where(inArray(notificationEmails.status, statuses)) : q).all();
}
