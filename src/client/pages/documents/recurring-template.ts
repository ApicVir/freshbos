/**
 * A recurring template edited in the invoice editor (#244): the template's own settings (schedule
 * and delivery), and the API body that turns the editor's invoice into a template.
 *
 * FreshBooks edits recurring templates in the invoice editor, with "Recurring Template Settings"
 * (how often, how many, when to send) beside it, and offers "Make Recurring" on a new invoice.
 */
import { scheduleFromCode, schedulePayload } from "../recurring-schedule";
import type { ScheduleValues } from "../recurring-schedule";

/** FreshBooks frequency codes, as stored; older templates may hold the label instead. */
export const RECURRING_FREQUENCIES: Array<{ code: string; label: string }> = [
  { code: "w", label: "Weekly" },
  { code: "2w", label: "Every 2 weeks" },
  { code: "4w", label: "Every 4 weeks" },
  { code: "m", label: "Monthly" },
  { code: "2m", label: "Every 2 months" },
  { code: "3m", label: "Quarterly" },
  { code: "6m", label: "Every 6 months" },
  { code: "y", label: "Yearly" },
  { code: "2y", label: "Every 2 years" },
];
const FREQUENCY_ALIASES: Record<string, string> = {
  "every 2 weeks": "2w",
  "every 4 weeks": "4w",
  quarterly: "3m",
  "every 6 months": "6m",
  annually: "y",
};

export function frequencyCode(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  const byCode = RECURRING_FREQUENCIES.find((f) => f.code === v.toLowerCase());
  if (byCode) return byCode.code;
  const byLabel = RECURRING_FREQUENCIES.find((f) => f.label.toLowerCase() === v.toLowerCase());
  return byLabel?.code ?? FREQUENCY_ALIASES[v.toLowerCase()] ?? (v || "m");
}

export type TemplateSettingsValues = {
  schedule: ScheduleValues;
  /** Email each invoice to the client (else it's saved as a draft). */
  sendEmail: boolean;
  includePdf: boolean;
  /** Charge the client's saved card when each invoice is created. */
  autoBill: boolean;
  /** Payment due, in days after each issue date. */
  dueOffsetDays: string;
  status: string;
  /**
   * FreshBooks' unbilled time and expenses line: each invoice pulls in the client's unbilled time
   * and/or expenses up to its issue date (src/server/recurring/recurring.ts).
   */
  unbilled: { time: boolean; expenses: boolean; format: "detailed" | "grouped" | "simple" };
  /** The template's own email: To and Cc (comma-separated), subject and message; empty = defaults. */
  email: { to: string; cc: string; subject: string; message: string };
};

type TemplateRowLike = {
  frequency?: string | null;
  nextDate?: string | null;
  occurrences?: number | null;
  totalOccurrences?: number | null;
  sendEmail?: boolean | null;
  includePdf?: boolean | null;
  autoBill?: boolean | null;
  status?: string | null;
  rawJson?: unknown;
};

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The settings of a stored template, or a new template's defaults. */
export function templateSettingsFrom(
  tpl: TemplateRowLike | null | undefined,
  today: string,
): TemplateSettingsValues {
  const raw = isRec(tpl?.rawJson) ? tpl.rawJson : {};
  const due = Number(raw.due_offset_days ?? raw.dueOffsetDays);
  const unbilled = isRec(raw.unbilled) ? raw.unbilled : {};
  const email = isRec(raw.email) ? raw.email : {};
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    schedule: scheduleFromCode(
      frequencyCode(tpl?.frequency ?? (raw.frequency as string | undefined)),
      tpl?.nextDate ?? (raw.next_date as string | undefined) ?? null,
      today,
      Number(tpl?.occurrences ?? 0),
      Number(tpl?.totalOccurrences ?? 0),
    ),
    sendEmail: tpl ? Boolean(tpl.sendEmail) : true,
    includePdf: tpl ? tpl.includePdf !== false : true,
    autoBill: Boolean(tpl?.autoBill),
    dueOffsetDays: Number.isFinite(due) && due >= 0 ? String(Math.round(due)) : "30",
    status: tpl?.status || "Active",
    unbilled: {
      time: Boolean(unbilled.time),
      expenses: Boolean(unbilled.expenses),
      format:
        unbilled.format === "grouped" || unbilled.format === "simple"
          ? unbilled.format
          : "detailed",
    },
    email: {
      to: text(email.to),
      cc: text(email.cc),
      subject: text(email.subject),
      message: text(email.message),
    },
  };
}

/**
 * FreshBooks doesn't backdate a recurring template: its next issue date must be today or later.
 * A past date would bill every missed period at once. An existing template may keep a past date it
 * already has (the schedule catches it up); only a new or changed date is checked.
 */
export function pastNextDateProblem(
  nextDate: string,
  today: string,
  savedNextDate?: string | null,
): string | null {
  if (!nextDate || nextDate >= today || nextDate === savedNextDate) return null;
  return "The next issue date can't be in the past. Choose today or a later date.";
}

/** Why the delivery settings can't be saved, or null. (The schedule is checked by scheduleProblem.) */
export function templateSettingsProblem(settings: TemplateSettingsValues): string | null {
  const due = settings.dueOffsetDays.trim();
  if (!/^\d+$/.test(due) || Number(due) > 365)
    return "Payment due must be a whole number of days from 0 to 365 after the issue date.";
  return null;
}

/** Invoice-only fields the editor's body carries that a template doesn't keep. */
const INVOICE_ONLY_KEYS = [
  "invoiceNumber",
  "estimateNumber",
  "dueDate",
  "depositPercent",
  "depositAmount",
  "allowPartialPayments",
  "paymentSchedule",
  "lateReminders",
  "lateFee",
  "paymentRemindersEnabled",
  "lateFeesEnabled",
  "proposalSections",
  "rich_proposal",
  "status",
  "uiStatus",
  "attachments",
] as const;

/**
 * The template body for the editor's invoice body (paperDocToApiBody) and the settings. The
 * template keeps the lines, taxes, discount, notes, terms, PO number, currency and online payments;
 * `createDate` is kept from the stored template (a new one starts today).
 */
export function templateBody(
  invoiceBody: Record<string, unknown>,
  settings: TemplateSettingsValues,
  opts: { createDate: string; occurrences?: number; isNew: boolean },
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...invoiceBody };
  for (const key of INVOICE_ONLY_KEYS) delete body[key];
  const { frequency, nextDate, totalOccurrences } = schedulePayload(
    settings.schedule,
    opts.occurrences ?? 0,
  );
  const onlinePayments = body.onlinePaymentsEnabled !== false;
  return {
    ...body,
    createDate: opts.createDate,
    frequency,
    nextDate,
    totalOccurrences,
    sendEmail: settings.sendEmail,
    includePdf: settings.sendEmail && settings.includePdf,
    // AutoPay charges online, so it needs online payments on.
    autoBill: onlinePayments && settings.autoBill,
    dueOffsetDays: Math.min(365, Math.max(0, Math.round(Number(settings.dueOffsetDays) || 0))),
    unbilled:
      settings.unbilled.time || settings.unbilled.expenses ? { ...settings.unbilled } : null,
    email: {
      to: settings.email.to.trim(),
      cc: settings.email.cc.trim(),
      subject: settings.email.subject.trim(),
      message: settings.email.message.trim(),
    },
    // A new template made here starts Active (FreshBooks starts it on its first issue date).
    ...(opts.isNew ? { status: "Active" } : { status: settings.status }),
  };
}
