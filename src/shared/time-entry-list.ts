/**
 * Time Tracking's All list: its filters, search and sort, shared by the page and the server that
 * filters, sorts and pages it (src/server/ops/domain-list-pages.ts).
 */

/** A time entry as the server lists and filters it. */
export type TimeEntryListRow = {
  sourceId: string;
  identitySourceId: string;
  /** The day it was logged (YYYY-MM-DD). */
  date: string;
  clientSourceId: string | null;
  projectSourceId: string | null;
  serviceSourceId: string | null;
  clientName: string;
  projectName: string;
  serviceName: string;
  note: string;
  duration: number;
  billed: boolean;
  billable: boolean;
};

export type TimeEntryStatusFilter = "Billed" | "Unbilled" | "Billable" | "Non-Billable";

export type TimeEntryListFilters = {
  member?: string;
  q?: string;
  status?: TimeEntryStatusFilter;
  project?: string;
};

export function filterTimeEntryList(
  rows: TimeEntryListRow[],
  f: TimeEntryListFilters,
): TimeEntryListRow[] {
  const q = f.q?.trim().toLowerCase() ?? "";
  return rows.filter((e) => {
    if (f.member && e.identitySourceId !== f.member) return false;
    if (f.project && (e.projectSourceId ?? "") !== f.project) return false;
    if (f.status === "Billed" && !e.billed) return false;
    if (f.status === "Unbilled" && !(!e.billed && e.billable)) return false;
    if (f.status === "Billable" && !e.billable) return false;
    if (f.status === "Non-Billable" && e.billable) return false;
    if (q) {
      const fields = [e.clientName, e.projectName, e.serviceName, e.note, e.date];
      if (!fields.some((v) => v.toLowerCase().includes(q))) return false;
    }
    return true;
  });
}

export type TimeEntryListSort = "date" | "clientProject" | "serviceNote" | "durationStatus";

export function sortTimeEntryList(
  rows: TimeEntryListRow[],
  key: TimeEntryListSort | null | undefined,
  dir: 1 | -1 = -1,
): TimeEntryListRow[] {
  const value = (e: TimeEntryListRow): string | number =>
    key === "clientProject"
      ? e.projectName.toLowerCase()
      : key === "serviceNote"
        ? e.serviceName.toLowerCase()
        : key === "durationStatus"
          ? e.duration
          : e.date;
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}
