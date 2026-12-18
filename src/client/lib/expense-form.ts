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
