// A client's or project's PO number goes onto their new invoices, estimates and recurring
// templates (#1556): the project's wins over the client's, and a PO number typed on the document is
// kept. The server applies the same rule to documents made without the editor
// (src/server/repositories/resources.ts, newDocumentPoNumber).

/** The one project a document's lines bill, if they bill exactly one. */
export function documentProjectId(
  lines: ReadonlyArray<{ projectSourceId?: string | null }>,
): string | undefined {
  const ids = new Set(
    lines.map((l) => l.projectSourceId).filter((id): id is string => Boolean(id)),
  );
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** The PO number a document's project, else its client, suggests ("" when neither has one). */
export function suggestedPoNumber(opts: {
  clientPoNumber?: string | null;
  projectPoNumber?: string | null;
}): string {
  return opts.projectPoNumber?.trim() || opts.clientPoNumber?.trim() || "";
}

/**
 * The PO number field once the suggestion changes from `previous` to `next`: an empty field, or one
 * still showing the previous suggestion, takes the new one; anything else was typed and is kept.
 */
export function prefilledPoNumber(current: string, previous: string, next: string): string {
  return current.trim() === "" || current === previous ? next : current;
}
