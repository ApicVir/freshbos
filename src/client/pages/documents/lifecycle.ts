// Archive / restore / delete for invoices and estimates.
// Archive hides a document (visibilityState 2) and can be undone with Restore.
// Delete removes it from the active lists and reports (the server soft-deletes, visibilityState 1); it
// is listed under "View deleted" and can be restored from there, as in FreshBooks. Delete is refused for
// invoices that have payments recorded. Every destructive action asks for confirmation first.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiSend } from "../../lib/api";
import { useToast } from "../../components/toast";

export type LifecycleResource = "invoices" | "estimates";

type DocRow = {
  sourceId: string;
  invoiceNumber?: string | null;
  estimateNumber?: string | null;
  amount?: string | number | null;
  outstanding?: string | number | null;
  paid?: string | number | null;
};

const LABEL: Record<LifecycleResource, string> = { invoices: "invoice", estimates: "estimate" };

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function docName(resource: LifecycleResource, row: DocRow) {
  const num = resource === "invoices" ? row.invoiceNumber : row.estimateNumber;
  return `${LABEL[resource]} ${num ?? row.sourceId}`;
}

/** True when money has been recorded against an invoice (payments or applied credit). */
export function hasRecordedPayments(row: DocRow): boolean {
  const paid = Number(row.paid ?? 0);
  if (Number.isFinite(paid) && paid > 0.004) return true;
  const amount = Number(row.amount ?? 0);
  const outstanding = row.outstanding == null ? amount : Number(row.outstanding);
  return Number.isFinite(amount) && Number.isFinite(outstanding) && amount - outstanding > 0.004;
}

/** The lists besides the active one: archived (visibilityState 2) or deleted (visibilityState 1). */
export type HiddenView = "archived" | "deleted";

/**
 * Archived or deleted documents, for the "View archived" and "View deleted" lists. Like FreshBooks, a
 * deleted invoice or estimate can still be found and restored.
 */
export function useArchivedDocuments<T>(resource: LifecycleResource, view: HiddenView | null) {
  return useQuery({
    enabled: view !== null,
    queryKey: ["resources", resource, view ?? "archived"],
    queryFn: () =>
      apiGet<{ data: T[] }>(
        `/api/resources/${resource}?visibilityState=${view === "deleted" ? 1 : 2}`,
      ).then((r) => r.data),
  });
}

export function useDocumentLifecycle(resource: LifecycleResource) {
  const qc = useQueryClient();
  const toast = useToast();
  const label = LABEL[resource];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["resources", resource] });
    qc.invalidateQueries({ queryKey: ["resource", resource] });
    qc.invalidateQueries({ queryKey: ["dashboard"] });
  };

  const setVisibility = async (rows: DocRow[], visibilityState: number) => {
    let done = 0;
    try {
      for (const row of rows) {
        await apiSend(`/api/resources/${resource}/${encodeURIComponent(row.sourceId)}`, "PUT", {
          visibilityState,
        });
        done++;
      }
      return { done, error: null as string | null };
    } catch (err) {
      return { done, error: err instanceof Error ? err.message : String(err) };
    } finally {
      refresh();
    }
  };

  /** Archive after confirmation. Resolves true when every row was archived. */
  const archive = async (rows: DocRow[]): Promise<boolean> => {
    if (rows.length === 0) return false;
    const what = rows.length === 1 ? docName(resource, rows[0]) : plural(rows.length, label);
    if (
      !window.confirm(
        `Archive ${what}? Archived ${label}s are hidden from lists and can be restored later.`,
      )
    )
      return false;
    const { done, error } = await setVisibility(rows, 2);
    if (error) {
      toast(`Archived ${done} of ${rows.length}, then failed: ${error}`, "error");
      return false;
    }
    toast(`Archived ${what}. Use "View archived" to restore.`, "success");
    return true;
  };

  /** Restore archived or deleted documents. The server's restore puts a deleted one back as it was. */
  const restore = async (rows: DocRow[]): Promise<boolean> => {
    if (rows.length === 0) return false;
    let done = 0;
    let error: string | null = null;
    try {
      for (const row of rows) {
        await apiSend(
          `/api/resources/${resource}/${encodeURIComponent(row.sourceId)}/actions/restore`,
          "POST",
          {},
        );
        done++;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      refresh();
    }
    if (error) {
      toast(`Restored ${done} of ${rows.length}, then failed: ${error}`, "error");
      return false;
    }
    toast(
      `Restored ${rows.length === 1 ? docName(resource, rows[0]) : plural(rows.length, label)}`,
      "success",
    );
    return true;
  };

  /** Delete after confirmation. Invoices with payments are refused (archive them instead). */
  const remove = async (rows: DocRow[]): Promise<boolean> => {
    if (rows.length === 0) return false;
    const blocked = resource === "invoices" ? rows.filter(hasRecordedPayments) : [];
    if (blocked.length > 0) {
      toast(
        blocked.length === rows.length
          ? `Can't delete ${blocked.length === 1 ? docName(resource, blocked[0]) : "these invoices"}: payments are recorded. Remove the payments first, or archive instead.`
          : `${plural(blocked.length, "invoice")} have payments recorded and can't be deleted. Deselect them, or archive instead.`,
        "error",
      );
      return false;
    }
    const what = rows.length === 1 ? docName(resource, rows[0]) : plural(rows.length, label);
    if (
      !window.confirm(
        `Delete ${what}? This removes ${rows.length === 1 ? "it" : "them"} from your lists and reports. You can restore deleted ${label}s from "View deleted".`,
      )
    )
      return false;
    let done = 0;
    try {
      for (const row of rows) {
        await apiSend(`/api/resources/${resource}/${encodeURIComponent(row.sourceId)}`, "DELETE");
        done++;
      }
      toast(`Deleted ${what}`, "success");
      return true;
    } catch (err) {
      toast(
        `Deleted ${done} of ${rows.length}, then failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return false;
    } finally {
      refresh();
    }
  };

  return { archive, restore, remove };
}
