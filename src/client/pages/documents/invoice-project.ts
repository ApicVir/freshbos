// The invoice editor's Project setting (#1575): an invoice is linked to one of its own client's
// projects, as Assign to Project links it (the server refuses another client's project).

/** A project the editor can link the invoice to. */
export type DocumentProjectOption = {
  id: string;
  name: string;
  /** The project's client ("" for an internal project). */
  clientId: string;
  /** The project's PO number: a new invoice linked to it starts with it (#1556). */
  poNumber?: string;
};

/**
 * The projects the editor offers: only the chosen client's (none without a client). The project
 * already linked stays listed, so the picker never shows a blank for an older invoice.
 */
export function projectChoicesForClient(
  projects: readonly DocumentProjectOption[],
  clientId: string | null | undefined,
  currentId = "",
): DocumentProjectOption[] {
  const client = clientId ?? "";
  return projects.filter(
    (p) => (client !== "" && p.clientId === client) || (currentId !== "" && p.id === currentId),
  );
}

/**
 * The project kept when the invoice's client changes: cleared when the client is cleared or the
 * project belongs to another client. A project not (yet) in the list is kept: the server checks it.
 */
export function projectAfterClientChange(
  projects: readonly DocumentProjectOption[],
  projectId: string,
  clientId: string | null | undefined,
): string {
  if (!projectId) return projectId;
  if (!clientId) return "";
  const project = projects.find((p) => p.id === projectId);
  if (!project) return projectId;
  return project.clientId === clientId ? projectId : "";
}

/** The editor's project options from the projects list (rows from /api/resources/projects). */
export function documentProjectOptions(
  rows: ReadonlyArray<{
    sourceId: string;
    title?: string | null;
    clientSourceId?: unknown;
    poNumber?: string | null;
    rawJson?: unknown;
  }>,
): DocumentProjectOption[] {
  return rows.map((p) => {
    const raw = (p.rawJson ?? {}) as Record<string, unknown>;
    const po = String(p.poNumber ?? "").trim();
    return {
      id: String(p.sourceId),
      name: String(p.title ?? raw.title ?? p.sourceId),
      clientId: String(p.clientSourceId ?? raw.client_id ?? ""),
      ...(po ? { poNumber: po } : {}),
    };
  });
}
