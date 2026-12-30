/**
 * Default Notes and Terms (#1574, FreshBooks' Settings → Invoices / Estimates): text a new invoice or
 * estimate starts with, such as bank transfer details or a late fee policy. Kept in Settings →
 * Invoices (`invoices` section). They prefill new documents only: existing ones keep what they have,
 * and each document can still change its own. Invoices (and recurring templates, and invoices
 * generated from time) use the invoice defaults; estimates and proposals use their own.
 */

/** Longest default, as for a document's own notes and terms. */
export const MAX_DEFAULT_TEXT_LENGTH = 100_000;

export type DocumentDefaults = { notes: string; terms: string };

/** The settings keys, in the `invoices` section. */
export const DOCUMENT_DEFAULT_KEYS = [
  "defaultNotes",
  "defaultTerms",
  "estimateDefaultNotes",
  "estimateDefaultTerms",
] as const;

export type DocumentDefaultKey = (typeof DOCUMENT_DEFAULT_KEYS)[number];

/** How Settings → Invoices labels each default. */
export const DOCUMENT_DEFAULT_LABEL: Record<DocumentDefaultKey, string> = {
  defaultNotes: "Default invoice notes",
  defaultTerms: "Default invoice terms",
  estimateDefaultNotes: "Default estimate notes",
  estimateDefaultTerms: "Default estimate terms",
};

/** A stored default: a string, else "". Kept as typed (line breaks, spacing); blank is "". */
export function normalizeDefaultText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim() ? value : "";
}

/** The defaults a new document of this type starts with. Credit notes have none. */
export function documentDefaultsFor(
  profile: {
    invoiceDefaultNotes?: string;
    invoiceDefaultTerms?: string;
    estimateDefaultNotes?: string;
    estimateDefaultTerms?: string;
  },
  type: string,
): DocumentDefaults {
  if (type === "invoice")
    return {
      notes: profile.invoiceDefaultNotes ?? "",
      terms: profile.invoiceDefaultTerms ?? "",
    };
  if (type === "estimate" || type === "proposal")
    return {
      notes: profile.estimateDefaultNotes ?? "",
      terms: profile.estimateDefaultTerms ?? "",
    };
  return { notes: "", terms: "" };
}
