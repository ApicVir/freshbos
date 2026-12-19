/**
 * What the Edit Recurring Template form may change, and the body it sends (#244).
 *
 * The form shows a template's total and its first line's description. Sending them back unchanged
 * must never re-price the template, so they are sent only when the user changed them. A template
 * with several lines, a tax or a discount can't be re-priced from a total (the server refuses it),
 * so the form disables Amount there.
 */

import { normalizeMoney } from "./money";

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const n = (v: unknown): number => {
  const x = Number(isRec(v) ? v.amount : v);
  return Number.isFinite(x) ? x : 0;
};
const cents = (v: unknown): number => Math.round(n(v) * 100);

/** The parts of a stored template the form needs. */
export type RecurringTemplateShape = {
  amount?: unknown;
  description?: unknown;
  linesJson?: unknown;
  discountValue?: unknown;
  discountTotal?: unknown;
  rawJson?: unknown;
};

/** Why a template's amount can't be edited as a total, or null when it can (one untaxed line, no discount). */
export function amountLockedReason(tpl: RecurringTemplateShape | null | undefined): string | null {
  if (!tpl) return null;
  const lines = Array.isArray(tpl.linesJson) ? tpl.linesJson.filter(isRec) : [];
  if (lines.length > 1) return "This template has several lines.";
  const taxed = lines.some(
    (l) => n(l.taxRate1 ?? l.taxAmount1) !== 0 || n(l.taxRate2 ?? l.taxAmount2) !== 0,
  );
  if (taxed) return "This template's line is taxed.";
  if (n(tpl.discountValue) > 0 || Math.abs(n(tpl.discountTotal)) > 0)
    return "This template has a discount.";
  return null;
}

/** The description the form shows for a template. */
export function templateDescription(tpl: RecurringTemplateShape | null | undefined): string {
  const raw = isRec(tpl?.rawJson) ? tpl.rawJson : {};
  const d = tpl?.description ?? raw.description;
  return typeof d === "string" ? d : "";
}

/**
 * The form's amount and description as body fields: for a new template always, for an existing one
 * only those the user changed.
 */
export function changedAmountAndDescription(
  initial: RecurringTemplateShape | null | undefined,
  form: { amount: string; description: string },
): { amount?: string; description?: string } {
  // Exact half-up to the cent (55.555 → 55.56), never through a binary float's toFixed. The form
  // refuses more than 2 decimals before it gets here (moneyAmountProblem).
  const amount = normalizeMoney(form.amount.trim() || 0);
  if (!initial) return { amount, description: form.description };
  const out: { amount?: string; description?: string } = {};
  if (cents(amount) !== cents(initial.amount)) out.amount = amount;
  if (form.description !== templateDescription(initial)) out.description = form.description;
  return out;
}

/**
 * The currency the template form shows. It follows the client (picked in the form, or the client
 * page the form was opened from), like the invoice editor, until the user picks a currency. An
 * existing template keeps its own currency while it keeps its client.
 */
export function templateFormCurrency(opts: {
  /** The currency the user picked in the form, if they did. */
  chosen?: string | null;
  initial?: { clientSourceId?: string | null; currencyCode?: string | null } | null;
  clientSourceId: string;
  clientCurrency?: string | null;
  fallback: string;
}): string {
  if (opts.chosen) return opts.chosen;
  const { initial } = opts;
  if (initial && (initial.clientSourceId ?? "") === opts.clientSourceId && initial.currencyCode)
    return initial.currencyCode;
  return opts.clientCurrency || initial?.currencyCode || opts.fallback;
}
