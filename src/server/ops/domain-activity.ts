/** Sent emails (/api/emails, /api/emails/send) and per-user notifications (/api/notifications*). */
import { statementPeriodProblem } from "../../shared/client-statement";
import { desc, eq, notLike } from "drizzle-orm";
import { AUTOMATIC_AUDIT_PREFIX } from "../audit/record-changes";
import { z } from "zod";
import { agreements, appEvents, clients, invoices, retainers } from "../../db/schema";
import { isAccountEmailType } from "../../shared/account-emails";
import { resolveEmailTemplate } from "../../shared/email-templates";
import { LOCKED_SKIP_EVENT, lockedSkipsNotification } from "../recurring/locked-skips";
import { listReadNotificationIds, markNotificationsRead, rateLimit } from "../services/auth-store";
import { listSentEmails, sendEmail } from "../services/email-service";
import { getTeamMemberByUserId } from "../services/auth-service";
import type { ModuleKey } from "../services/auth-service";
import { formatMoney, getBusinessProfile, readSettings } from "../settings-store";
import { isoDateField, isRecord, sessionOf, stringOrNull } from "./domain-shared";
import { assertClientRefsVisible, canSeeSentEmail, clientFilterOf } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

export const ListEmailsInput = z.object({
  entityType: z.string().max(100).optional(),
  entitySourceId: z.string().max(300).optional(),
  clientSourceId: z.string().max(300).optional(),
  q: z.string().max(500).optional(),
});

export const listEmails = defineOp({
  access: "session",
  input: ListEmailsInput,
  run: (ctx, filters) => {
    // Invite, reset and sign-in emails: owners only (canSeeSentEmail).
    const rows = listSentEmails(ctx.db, filters).filter((row) => canSeeSentEmail(ctx, row));
    // Client Access: emails to clients the member can't see are left out.
    const allow = clientFilterOf(ctx);
    return {
      data: allow
        ? rows.filter((r) =>
            allow((r as { clientSourceId?: string | null }).clientSourceId ?? null),
          )
        : rows,
    };
  },
});

const recipients = z
  .union([z.string().max(5000), z.array(z.string().max(500)).max(100)])
  .nullable()
  .optional();
const text = (max: number) => z.string().max(max).nullable().optional();

/** Body of POST /api/emails/send. Several aliases are accepted for the recipient and message fields. */
export const SendEmailBody = z.object({
  clientSourceId: text(300),
  entityType: text(100),
  entitySourceId: text(300),
  toEmail: recipients,
  to: recipients,
  email: recipients,
  ccEmails: recipients,
  ccEmail: recipients,
  cc: recipients,
  subject: text(1000),
  body: text(200_000),
  message: text(200_000),
  bodyHtml: text(200_000),
  bodyText: text(200_000),
  attachPdf: z.boolean().optional(),
  /** Statement period (YYYY-MM-DD) for client statements. */
  periodStart: isoDateField().nullable().optional(),
  periodEnd: isoDateField().nullable().optional(),
});

const joinList = (v: string | string[] | null | undefined) => (Array.isArray(v) ? v.join(", ") : v);

/**
 * GET /api/emails/templates: the invoice, estimate and statement templates from Settings → Email,
 * for the send dialog. Readable
 * by anyone who can send invoices or estimates (the Settings endpoints need the Settings module).
 * Template variables ({{invoice_number}}, {{client_first_name}}, ...) are filled in on send.
 */
export const emailTemplates = defineOp({
  access: "session",
  run: ({ db }) => {
    const settings = readSettings(db) as Record<string, any>;
    const emails = settings.emails ?? {};
    // Empty subject or message: the send dialog uses the built-in text in the client's language.
    const invoice = resolveEmailTemplate(settings, "invoice");
    const estimate = resolveEmailTemplate(settings, "estimate");
    const statement = resolveEmailTemplate(settings, "statement");
    return {
      ok: true as const,
      data: {
        invoiceSubject: invoice.subject,
        invoiceMessage: invoice.body,
        estimateSubject: estimate.subject,
        estimateMessage: estimate.body,
        statementSubject: statement.subject,
        statementMessage: statement.body,
        signature: typeof emails.emailSignature === "string" ? emails.emailSignature : "",
        /** Each type's signature: its own, else the one above. */
        signatures: {
          invoice: invoice.effectiveSignature,
          estimate: estimate.effectiveSignature,
          statement: statement.effectiveSignature,
        },
        ccSelf: emails.ccSelf === true,
        attachPdf: emails.attachPdf !== false,
      },
    };
  },
});

export const sendEmailOp = defineOp({
  access: "session",
  input: SendEmailBody,
  run: async (ctx, payload) => {
    const auth = sessionOf(ctx);
    if (!rateLimit(`email-send:${auth.userSourceId}`, 60, 60 * 60 * 1000)) {
      throw new OpError(429, "Too many emails sent. Try again later.");
    }
    // Invite, reset and sign-in emails are sent by the app only (and shown to owners only).
    if (isAccountEmailType(payload.entityType))
      throw new OpError(400, "This email type is sent by the app and can't be sent here");
    // Client Access: no emails to (or about the documents of) clients the member can't see.
    assertClientRefsVisible(ctx, {
      clientSourceId: payload.clientSourceId ?? null,
      ...(payload.entityType === "invoice" ? { invoiceSourceId: payload.entitySourceId } : {}),
      ...(payload.entityType === "estimate" || payload.entityType === "proposal"
        ? { estimateSourceId: payload.entitySourceId }
        : {}),
      ...(payload.entityType === "statement" || payload.entityType === "client_statement"
        ? { clientSourceId: payload.clientSourceId ?? payload.entitySourceId }
        : {}),
    });
    if (payload.entityType === "statement" || payload.entityType === "client_statement") {
      const periodProblem = statementPeriodProblem(payload.periodStart, payload.periodEnd);
      if (periodProblem) throw new OpError(400, periodProblem);
    }
    // sendEmail throws EmailNotConfiguredError (503), EmailValidationError (400) or
    // EmailDeliveryError (502); executeOp keeps those statuses.
    const sent = await sendEmail(ctx.db, {
      clientSourceId: payload.clientSourceId ?? null,
      entityType: payload.entityType ?? "custom",
      entitySourceId: payload.entitySourceId ?? null,
      toEmail: joinList(payload.toEmail ?? payload.to ?? payload.email),
      ccEmail: joinList(payload.ccEmail ?? payload.cc ?? payload.ccEmails ?? null),
      subject: payload.subject ?? null,
      body: payload.body ?? payload.message ?? payload.bodyText ?? payload.bodyHtml ?? "",
      attachPdf: payload.attachPdf,
      periodStart: payload.periodStart ?? null,
      periodEnd: payload.periodEnd ?? null,
    });
    ctx.services.recordEvent("emails.send", "domain-api", {
      userSourceId: auth.userSourceId,
      entityType: sent.entityType,
      sourceId: sent.entitySourceId,
      subject: sent.subject,
    });
    return { ok: true as const, data: sent };
  },
});

// ---------------------------------------------------------------------------
// Notifications (read state is per user)
// ---------------------------------------------------------------------------

const RECENT_EVENTS = 40;

/** The module a caller needs to see an event. Events that map to no module are shown only to members with Settings access. */
function moduleForEvent(type: string, payload: Record<string, unknown>): ModuleKey | null {
  if (type.startsWith("invoice.") || type.startsWith("invoices.")) return "invoices";
  // Recurring templates and the invoices they issue (src/server/recurring).
  if (type.startsWith("recurring.")) return "invoices";
  if (type.startsWith("estimate.") || type.startsWith("estimates.")) return "estimates";
  // Agreements (#361) sit with Estimates (src/shared/api-permissions.ts).
  if (type.startsWith("agreements.") || type.startsWith("agreement_templates.")) return "estimates";
  if (type === "checkout_link.paid" || type.startsWith("payments.")) return "payments";
  if (type.startsWith("banking.")) return "banking";
  if (
    type === "clients.card_saved" ||
    type === "clients.card_removed" ||
    type === "clients.card_setup_started" ||
    type === "clients.card_requested" ||
    type === "client_portal.login" ||
    type === "clients.merged" ||
    type === "client_portal.team_invited" ||
    type === "client_portal.team_removed"
  )
    return "clients";
  if (type.startsWith("team_members.")) return "teamMembers";
  if (type === "emails.send") {
    const entity = String(payload.entityType ?? "");
    if (entity === "invoice") return "invoices";
    if (entity === "estimate" || entity === "proposal") return "estimates";
    if (entity === "statement" || entity === "client_statement") return "clients";
    if (entity === "team_invite" || entity === "auth_password_reset") return "teamMembers";
    return "settings";
  }
  return null;
}

/** Events that are never notifications: sign-ins happen all day and are not news. */
const QUIET_EVENTS = new Set(["auth.login", "auth.two_factor.failed"]);

/**
 * The recent events the caller is notified about: those their modules cover, minus quiet events
 * and things they did themselves (their own sign-in, settings change or new record).
 */
function notificationEvents(ctx: OpContext) {
  const auth = sessionOf(ctx);
  const modules = auth.member.permissions.modules;
  return (
    ctx.db
      .select()
      .from(appEvents)
      // The audit trail of automatic changes (src/server/audit/record-changes.ts) is not news.
      .where(notLike(appEvents.type, `${AUTOMATIC_AUDIT_PREFIX}%`))
      .orderBy(desc(appEvents.id))
      .limit(RECENT_EVENTS)
      .all()
      .filter((ev) => {
        if (QUIET_EVENTS.has(ev.type)) return false;
        const payload = isRecord(ev.payloadJson) ? ev.payloadJson : {};
        if (payload.userSourceId && payload.userSourceId === auth.userSourceId) return false;
        // Events carry client names and amounts: only show the ones the caller's modules cover.
        const module = moduleForEvent(ev.type, payload);
        return module ? modules[module] === true : modules.settings === true;
      })
  );
}

const EVENT_TITLES: Record<string, string> = {
  "auth.login": "Signed in",
  "auth.password_reset_requested": "Password reset requested",
  "auth.password_reset": "Password reset",
  "auth.invite_accepted": "Invite accepted",
  "auth.change_password": "Password changed",
  "auth.profile.update": "Profile updated",
  "auth.admin_set_password": "Password set by the owner",
  "auth.token.create": "API token created",
  "auth.token.revoke": "API token revoked",
  "auth.two_factor.failed": "Wrong two-factor code",
  "auth.two_factor.locked": "Two-factor sign-in locked after too many wrong codes",
  "setup.completed": "Setup completed",
  "business_profile.update": "Business profile updated",
  "team_members.create": "Team member invited",
  "team_members.update": "Team member updated",
  "team_members.permissions.update": "Team member access changed",
  "team_members.delete": "Team member removed",
  "freshbooks.connected": "FreshBooks connected",
  "freshbooks.disconnected": "FreshBooks disconnected",
  "freshbooks.import.started": "FreshBooks import started",
  "ai.categorize": "Expenses categorized by AI",
  "ai.categorize.error": "AI categorization failed",
  "apps.expense_categorizer.run": "Expense categorizer ran",
  "files.upload": "File uploaded",
  "files.link": "File attached",
  "banking.simplefin.connect": "Bank connected",
  "banking.plaid.exchange": "Bank connected",
  "banking.plaid.sandbox_connect": "Bank connected",
};

const VERBS: Record<string, string> = {
  create: "created",
  update: "updated",
  delete: "deleted",
  archive: "archived",
  restore: "restored",
  undelete: "restored",
  duplicate: "duplicated",
  mark_sent: "marked sent",
  mark_billed: "marked billed",
  send_by_email: "emailed",
  share_link: "shared",
  accept: "accepted",
  decline: "declined",
  convert_to_invoice: "converted to an invoice",
  apply_credit: "credit applied",
  start_timer: "timer started",
  stop_timer: "timer stopped",
  generate_invoice: "invoiced",
  resolve_duplicate: "duplicate resolved",
};

/** "manualJournalEntries" → "Manual journal entry", "time_entries" → "Time entry". */
function recordLabel(name: string): string {
  const words = name
    .replaceAll(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  const singular = words
    .replace(/ies$/, "y")
    .replace(/(ss)es$/, "$1")
    .replace(/([^s])s$/, "$1");
  return singular.charAt(0).toUpperCase() + singular.slice(1);
}

/**
 * The owner's notice for a client's online payment that couldn't start: which invoice, and Stripe's
 * reason in plain words (an unsupported currency says so), so it can be fixed.
 */
export function checkoutFailedNotification(p: Record<string, unknown>): {
  title: string;
  message: string;
} {
  const number = stringOrNull(p.invoiceNumber);
  const currency = stringOrNull(p.currencyCode);
  const reason = String(p.message ?? "")
    .replace(/^Stripe:\s*/i, "")
    .trim();
  const title = `A client's online payment couldn't be started${number ? ` for invoice ${number}` : ""}`;
  if (/invalid currency|currenc(y|ies) .*not supported|supports these currencies/i.test(reason))
    return {
      title,
      message: `Your Stripe account can't take payments in ${currency ?? "this currency"}. Add the currency in Stripe, or ask the client to pay another way. Stripe said: ${reason}`,
    };
  return {
    title,
    message: reason
      ? `Stripe said: ${reason}`
      : "Stripe didn't say why. Check the Stripe dashboard.",
  };
}

/** A readable title for an event type, e.g. "settings.emails.update" → "Settings changed: Emails". */
export function eventTitle(type: string): string {
  if (EVENT_TITLES[type]) return EVENT_TITLES[type];
  const parts = type.split(".");
  if (parts[0] === "settings" && parts.length >= 2)
    return `Settings changed: ${recordLabel(parts[1])}`;
  if (parts.length === 2 && VERBS[parts[1]]) return `${recordLabel(parts[0])} ${VERBS[parts[1]]}`;
  const words = recordLabel(parts.join(" "));
  return words || "Activity";
}

export const listNotifications = defineOp({
  access: "session",
  run: (ctx) => {
    const { db, sqlite } = ctx;
    const auth = sessionOf(ctx);
    const profile = getBusinessProfile(db);
    const recentEvents = notificationEvents(ctx);
    const readIds = listReadNotificationIds(
      sqlite,
      auth.userSourceId,
      recentEvents.map((e) => e.id),
    );
    const money = (amount: unknown, currency: unknown) =>
      formatMoney(Number(amount) || 0, String(currency || profile.currency), profile.locale);

    const invoiceOf = (id: string | null) =>
      id
        ? db
            .select({ number: invoices.invoiceNumber, currencyCode: invoices.currencyCode })
            .from(invoices)
            .where(eq(invoices.sourceId, id))
            .get()
        : undefined;
    // "Acme Inc." or "Jane Doe": who a client event is about.
    const clientNameOf = (id: string | null) => {
      if (!id) return null;
      const c = db
        .select({
          organization: clients.organization,
          firstName: clients.firstName,
          lastName: clients.lastName,
        })
        .from(clients)
        .where(eq(clients.sourceId, id))
        .get();
      if (!c) return null;
      return (
        c.organization?.trim() || [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || null
      );
    };
    const retainerTitle = (id: string | null) =>
      id
        ? (db.select({ t: retainers.title }).from(retainers).where(eq(retainers.sourceId, id)).get()
            ?.t ?? null)
        : null;

    const items = recentEvents.map((ev) => {
      const p = isRecord(ev.payloadJson) ? ev.payloadJson : {};
      let title = eventTitle(ev.type);
      let message = "";
      let entityType: string | null = null;
      let entitySourceId: string | null = null;
      let linkUrl = "/";

      if (ev.type === "invoice.paid") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        title = `Payment received${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
        message = p.autoBill
          ? `${p.organization || "A client"}'s saved ${p.autoBillMethod === "bank" ? "bank account was debited" : "card was charged"} ${p.amount ? money(p.amount, p.currencyCode) : "for the invoice"}.`
          : `${p.organization || "A client"} paid ${p.amount ? money(p.amount, p.currencyCode) : "an invoice"}.`;
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/payments";
      } else if (ev.type === "payments.refunded" || ev.type === "payments.refund_not_applied") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        const label = p.invoiceNumber ? ` on invoice ${p.invoiceNumber}` : "";
        if (ev.type === "payments.refunded") {
          title = `Payment ${p.full ? "refunded" : "partly refunded"}${label}`;
          message = `${p.amount ? money(p.amount, p.currencyCode) : "A payment"} was refunded${p.source === "stripe" ? " in Stripe" : p.source === "paypal" ? " in PayPal" : ""}${p.organization ? ` to ${p.organization}` : ""}.`;
        } else {
          title = `A Stripe refund couldn't be recorded${label}`;
          message = String(p.message ?? "");
        }
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/payments";
      } else if (ev.type === LOCKED_SKIP_EVENT) {
        ({ title, message } = lockedSkipsNotification(p));
        linkUrl = "/settings/accounting";
      } else if (ev.type === "invoice.autobill_retrying") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        title = `Automatic payment failed, retrying${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
        message = `${p.organization ? `${p.organization}: ` : ""}${p.message ?? "The payment failed."} It will be tried again${typeof p.retryAt === "string" ? ` on ${p.retryAt.slice(0, 10)}` : " within 24 hours"}.`;
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
      } else if (ev.type === "invoice.autobill_failed") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        title = `Automatic charge didn't go through${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
        message = `${p.organization ? `${p.organization}: ` : ""}${p.message ?? "The saved card wasn't charged."}`;
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
      } else if (ev.type === "invoice.card_charge_failed") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        title = `${p.method === "bank" ? "Bank debit" : "Card charge"} didn't go through${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
        message = `${p.organization ? `${p.organization}: ` : ""}${p.card ? `${p.card}: ` : ""}${p.message ?? "The payment failed."}`;
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
      } else if (ev.type === "clients.card_saved" || ev.type === "clients.card_removed") {
        entityType = "client";
        entitySourceId = stringOrNull(p.clientSourceId);
        title =
          ev.type === "clients.card_saved"
            ? "Payment method saved for automatic billing"
            : p.reason === "mandate_inactive"
              ? "Bank debit authorization revoked"
              : "Saved payment method removed";
        const who = clientNameOf(entitySourceId);
        message = [who, p.card ? String(p.card) : ""].filter(Boolean).join(": ");
        linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
      } else if (
        ev.type === "clients.card_setup_started" ||
        ev.type === "clients.card_requested" ||
        ev.type === "client_portal.login"
      ) {
        entityType = "client";
        entitySourceId = stringOrNull(p.clientSourceId);
        const who = clientNameOf(entitySourceId) ?? "A client";
        if (ev.type === "clients.card_setup_started") {
          title = `${who} started adding a payment method`;
          message = "They were sent to Stripe's secure page. You're told again when it's saved.";
        } else if (ev.type === "clients.card_requested") {
          title = `Card details requested from ${who}`;
        } else {
          title = `${who} signed in to their client account`;
        }
        linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
      } else if (ev.type === "clients.merged") {
        entityType = "client";
        entitySourceId = stringOrNull(p.clientSourceId);
        title = "Clients merged";
        message = `${p.mergedClientName || "A client"} was merged into ${p.clientName || "another client"}.`;
        linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
      } else if (
        ev.type === "client_portal.team_invited" ||
        ev.type === "client_portal.team_removed"
      ) {
        entityType = "client";
        entitySourceId = stringOrNull(p.clientSourceId);
        title =
          ev.type === "client_portal.team_invited"
            ? "Client invited a team member"
            : "Client portal team member removed";
        message = String(p.email ?? "");
        linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
      } else if (ev.type === "invoice.viewed") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        title = `Invoice ${p.invoiceNumber || ""} viewed`.replaceAll(/\s+/g, " ");
        message = `${p.organization || "A client"} opened the invoice.`;
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
      } else if (ev.type === "estimate.viewed") {
        entityType = "estimate";
        entitySourceId = stringOrNull(p.estimateSourceId);
        title = `Estimate ${p.estimateNumber || ""} viewed`.replaceAll(/\s+/g, " ");
        message = `${p.organization || "A client"} opened the estimate.`;
        linkUrl = entitySourceId ? `/estimates/${entitySourceId}` : "/estimates";
      } else if (ev.type === "estimate.accepted" || ev.type === "estimates.mark_accepted") {
        entityType = "estimate";
        entitySourceId = stringOrNull(p.estimateSourceId ?? p.sourceId);
        title = `Estimate ${p.estimateNumber || ""} accepted`.replaceAll(/\s+/g, " ");
        message = p.signatureName
          ? `Accepted by ${p.signatureName}.`
          : "The estimate was accepted.";
        linkUrl = entitySourceId ? `/estimates/${entitySourceId}` : "/estimates";
      } else if (ev.type === "checkout_link.paid") {
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        title = "Checkout link payment received";
        message = `${p.customerName || "A customer"} paid ${money(p.amount, p.currencyCode)}.`;
        linkUrl = "/payments";
      } else if (ev.type === "banking.connection_broken") {
        entityType = "banking";
        entitySourceId = stringOrNull(p.connectionSourceId);
        title = "Bank connection needs attention";
        message = `${p.institutionName || "A bank account"} stopped syncing. Reconnect it to keep importing transactions.`;
        linkUrl = "/banking";
      } else if (ev.type === "banking.sync" || ev.type === "banking.import_statement") {
        entityType = "banking";
        entitySourceId = stringOrNull(p.sourceId ?? p.bankConnectionSourceId);
        title = ev.type === "banking.sync" ? "Bank feed synced" : "Bank statement imported";
        message = `${p.syncedTransactions ?? p.importedTransactionsCount ?? 0} transactions processed.`;
        linkUrl = "/accounting";
      } else if (ev.type === "auth.invite_accepted" && typeof p.userSourceId === "string") {
        const member = getTeamMemberByUserId(db, p.userSourceId);
        if (member) message = `${member.fullName || member.email} joined as ${member.roleLabel}.`;
        linkUrl = "/team-members";
      } else if (
        ev.type === "recurring.invoice_sent" ||
        ev.type === "recurring.send_failed" ||
        ev.type === "invoices.reminder" ||
        ev.type === "invoices.late_fee"
      ) {
        // Sent on their own by the alarm: recurring templates, retainer periods, reminders, late fees.
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        const inv = invoiceOf(entitySourceId);
        const number = inv?.number ?? "";
        const retainerId = stringOrNull(p.retainerSourceId);
        const kind = retainerId ? "Retainer invoice" : "Recurring invoice";
        if (ev.type === "recurring.invoice_sent") {
          title = `${kind} ${number} sent`.replaceAll(/\s+/g, " ").trim();
          message = retainerId
            ? `Created for the retainer "${retainerTitle(retainerId) || "Retainer"}" and emailed to the client.`
            : "Created from a recurring template and emailed to the client.";
        } else if (ev.type === "recurring.send_failed") {
          title = `${kind} ${number} couldn't be emailed`.replaceAll(/\s+/g, " ").trim();
          message = String(p.message ?? "");
        } else if (ev.type === "invoices.reminder") {
          title = `Payment reminder sent for invoice ${number}`.trim();
        } else {
          title = `Late fee added to invoice ${number}`.trim();
          message = p.amount ? `${money(p.amount, inv?.currencyCode)} late fee.` : "";
        }
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
      } else if (ev.type === "recurring.unbilled_skipped") {
        // A template's unbilled line left time off (no rate, no flat-rate price): say why (#313).
        entityType = "invoice";
        entitySourceId = stringOrNull(p.invoiceSourceId);
        const number = invoiceOf(entitySourceId)?.number ?? "";
        title = `Recurring invoice ${number} left some time off`.replaceAll(/\s+/g, " ");
        message = Array.isArray(p.reasons) ? p.reasons.map(String).join(" ") : "";
        linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/recurring-templates";
      } else if (ev.type === "recurring.error") {
        // An issue date whose invoice couldn't be made; it is tried again (#313).
        entityType = "recurring_template";
        entitySourceId = stringOrNull(p.profileSourceId);
        title = `A recurring invoice${p.label ? ` for ${String(p.label)}` : ""} couldn't be created`;
        message = `${String(p.message ?? "")} It will be tried again tomorrow, or as soon as the template is saved.`;
        linkUrl = entitySourceId
          ? `/recurring-templates/${entitySourceId}/edit`
          : "/recurring-templates";
      } else if (ev.type === "stripe.checkout_failed") {
        // A client's online payment couldn't start: tell the owner why (R5 bug 6).
        ({ title, message } = checkoutFailedNotification(p));
        const invoiceId = stringOrNull(p.invoiceSourceId);
        const clientId = stringOrNull(p.clientSourceId);
        entityType = invoiceId ? "invoice" : clientId ? "client" : null;
        entitySourceId = invoiceId ?? clientId;
        linkUrl = invoiceId
          ? `/invoices/${invoiceId}`
          : clientId
            ? `/clients/${clientId}`
            : "/settings/payments";
      } else if (ev.type.startsWith("agreements.") && stringOrNull(p.sourceId)) {
        // Agreements (#361): which one, who, and a link to it.
        entityType = "agreement";
        entitySourceId = stringOrNull(p.sourceId);
        const a = db
          .select({
            number: agreements.agreementNumber,
            title: agreements.title,
            clientSourceId: agreements.clientSourceId,
          })
          .from(agreements)
          .where(eq(agreements.sourceId, entitySourceId!))
          .get();
        const label = a
          ? `${a.number}${a.title ? ` (${a.title})` : ""}`
          : String(p.agreementNumber ?? "an agreement");
        const who = String(p.signer ?? "").trim() || clientNameOf(a?.clientSourceId ?? null) || "";
        const by = who || "A signer";
        const agreementTitles: Record<string, string> = {
          "agreements.signed": `${by} signed ${label}`,
          "agreements.declined": `${by} declined ${label}`,
          "agreements.viewed": `${by} viewed ${label}`,
          "agreements.awaiting_countersign": `${label} is waiting for your countersignature`,
          "agreements.completed": `${label} is signed by everyone`,
          "agreements.expired": `${label} expired unsigned`,
          "agreements.voided": `${label} was voided`,
          "agreements.sent": `${label} was sent for signature`,
          "agreements.invoice_sent": `Invoice sent because ${label} was signed`,
          "agreements.recurring_activated": `Recurring template started because ${label} was signed`,
        };
        title = agreementTitles[ev.type] ?? title;
        if (ev.type === "agreements.declined" && p.reason) message = String(p.reason).slice(0, 300);
        linkUrl = `/agreements/${entitySourceId}`;
      } else if (ev.type === "emails.send" || ev.type === "invoices.send_by_email") {
        entityType = stringOrNull(p.entityType) ?? "invoice";
        entitySourceId = stringOrNull(p.sourceId);
        title = "Email sent";
        message = String(p.subject ?? "");
        linkUrl = entitySourceId && entityType === "invoice" ? `/invoices/${entitySourceId}` : "/";
      }

      return {
        id: `event-${ev.id}`,
        type: ev.type,
        title,
        message,
        entityType,
        entitySourceId,
        linkUrl,
        read: readIds.has(ev.id),
        createdAt: ev.receivedAt,
      };
    });

    // Client Access: notifications about clients (or their documents) the member can't see are left out.
    const visibleItems = clientFilterOf(ctx)
      ? items.filter((i) => notificationVisible(ctx, i))
      : items;
    return {
      ok: true as const,
      unreadCount: visibleItems.filter((i) => !i.read).length,
      data: visibleItems,
    };
  },
});

function notificationVisible(
  ctx: OpContext,
  item: { entityType: string | null; entitySourceId: string | null },
): boolean {
  let id = item.entitySourceId;
  if (!id) return true;
  if (item.entityType === "agreement") {
    // Who the agreement is with decides it, as for its client's documents.
    const client = ctx.db
      .select({ c: agreements.clientSourceId })
      .from(agreements)
      .where(eq(agreements.sourceId, id))
      .get()?.c;
    if (!client) return true;
    item = { entityType: "client", entitySourceId: client };
    id = client;
  }
  const key =
    item.entityType === "invoice"
      ? "invoiceSourceId"
      : item.entityType === "estimate" || item.entityType === "proposal"
        ? "estimateSourceId"
        : item.entityType === "client"
          ? "clientSourceId"
          : null;
  if (!key) return true;
  try {
    assertClientRefsVisible(ctx, { [key]: id });
    return true;
  } catch {
    return false;
  }
}

export const MarkReadInput = z.object({
  ids: z.array(z.unknown()).optional(),
  all: z.boolean().optional(),
});

export const markRead = defineOp({
  access: "session",
  input: MarkReadInput,
  run: (ctx, body) => {
    const { db, sqlite } = ctx;
    const auth = sessionOf(ctx);
    const ids =
      body.all || !body.ids || body.ids.length === 0
        ? db
            .select({ id: appEvents.id })
            .from(appEvents)
            .orderBy(desc(appEvents.id))
            .limit(200)
            .all()
            .map((e) => e.id)
        : body.ids
            .slice(0, 500)
            .map((id) => Number(String(id).replace(/^event-/, "")))
            .filter((n) => Number.isInteger(n));
    markNotificationsRead(sqlite, auth.userSourceId, ids);
    const recent = notificationEvents(ctx).map((e) => e.id);
    const read = listReadNotificationIds(sqlite, auth.userSourceId, recent);
    return { ok: true as const, unreadCount: recent.filter((id) => !read.has(id)).length };
  },
});
