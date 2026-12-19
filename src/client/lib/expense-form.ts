// Small pure helpers for the New/Edit Expense form and the expense quick-edit drawer.
import type { GenericRow } from "./api";
import { projectClientId, projectsForClient } from "../pages/ops/projects";

/** The search params /expenses/new accepts. */
export type NewExpenseSearch = { recurring?: true };

/**
 * `?recurring=…` opens the form with Make Recurring on. TanStack Router JSON-encodes search
 * values, so the same flag can arrive as 1, "1", true or "true" (and old links as `%221%22`).
 */
export function validateNewExpenseSearch(search: Record<string, unknown>): NewExpenseSearch {
  const v = search.recurring;
  const on = v === true || v === 1 || v === "1" || v === "true" || v === '"1"';
  return on ? { recurring: true } : {};
}

/**
 * The projects an expense can be assigned to: the chosen client's, or every project when no client
 * is chosen. `currentId`, the project already saved on the expense, stays listed so the picker
 * never shows a blank for older records.
 */
export function expenseProjectsForClient<T extends GenericRow>(
  projects: T[],
  clientId: string,
  currentId = "",
): T[] {
  const list = projectsForClient(projects, clientId);
  if (!currentId || list.some((p) => String(p.sourceId) === currentId)) return list;
  const current = projects.find((p) => String(p.sourceId) === currentId);
  return current ? [current, ...list] : list;
}

/**
 * The project to keep when the expense's client changes: cleared when it belongs to another
 * client (or when the client is cleared), so an expense never points at one client and another
 * client's project.
 */
export function projectAfterClientChange(
  projects: GenericRow[],
  projectId: string,
  clientId: string,
): string {
  if (!projectId) return projectId;
  const project = projects.find((p) => String(p.sourceId) === projectId);
  if (!project) return projectId;
  return projectClientId(project) === clientId ? projectId : "";
}

/** The client a newly picked project implies (its own client), or the current one. */
export function clientForProject(
  projects: GenericRow[],
  projectId: string,
  clientId: string,
): string {
  if (!projectId) return clientId;
  const project = projects.find((p) => String(p.sourceId) === projectId);
  return (project && projectClientId(project)) || clientId;
}

type Row = Record<string, unknown>;

/**
 * The New Expense body for Duplicate (#276): a copy of every field the expense has (category,
 * taxes, client, project, billable and markup), dated `date`. `expense` and `taxes` are what
 * GET /api/expenses/:id returns (database column names). The amount is the total paid and the
 * taxes keep their amounts, so the copy books exactly what the original does.
 */
export function duplicateExpenseBody(expense: Row, taxes: Row[], date: string): Row {
  const text = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
  const ordered = [...taxes].sort((a, b) => Number(a.slot ?? 0) - Number(b.slot ?? 0)).slice(0, 2);
  const body: Row = {
    vendor: text(expense.vendor),
    categorySourceId: text(expense.category_source_id),
    date,
    notes: text(expense.notes) ?? "",
    amount: String(expense.amount ?? "0"),
    taxInclusive: true,
    currencyCode: text(expense.currency_code) ?? undefined,
    clientSourceId: text(expense.client_source_id),
    projectSourceId: text(expense.project_source_id),
    billable: Boolean(Number(expense.billable ?? 0)),
    markupPercent: Number(expense.markup_percent ?? 0) || 0,
  };
  ordered.forEach((t, i) => {
    body[`taxName${i + 1}`] = text(t.tax_name);
    body[`taxPercent${i + 1}`] = text(t.tax_percent);
    body[`taxAmount${i + 1}`] = text(t.tax_amount);
  });
  return body;
}
