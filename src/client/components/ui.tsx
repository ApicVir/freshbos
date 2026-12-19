import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { ChevronDown, Inbox, Search } from "lucide-react";

// ---------- Page header ----------
export function PageHeader({
  title,
  description,
  actions,
  back,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <div>
      {back}
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {actions && <div className="actions">{actions}</div>}
      </div>
    </div>
  );
}

// ---------- Status badge ----------
const STATUS_COLORS: Record<string, string> = {
  paid: "green",
  reconciled: "green",
  "in progress": "amber",
  unmatched: "amber",
  "auto-paid": "green",
  accepted: "green",
  completed: "green",
  signed: "green",
  "awaiting countersignature": "amber",
  active: "green",
  connected: "green",
  "reconnect needed": "red",
  "removed at the bank login": "amber",
  overdue: "red",
  declined: "red",
  disputed: "red",
  sent: "amber",
  viewed: "amber",
  partial: "amber",
  "partially paid": "amber",
  "deposit paid": "amber",
  "partially refunded": "amber",
  unpaid: "amber",
  pending: "amber",
  draft: "gray",
  inactive: "gray",
  "non-billable": "gray",
  outstanding: "blue",
  invoiced: "blue",
  billable: "blue",
};

export function StatusBadge({ status }: { status: string | null | undefined }) {
  if (!status) return <span className="faint">—</span>;
  const key = status.toLowerCase();
  const color = STATUS_COLORS[key] ?? "gray";
  return <span className={`badge ${color}`}>{status}</span>;
}

// ---------- Empty state ----------
export function EmptyState({ message = "No records to show." }: { message?: string }) {
  return (
    <div className="empty">
      <Inbox />
      <p>{message}</p>
    </div>
  );
}

export function Loading() {
  return <div className="spinner">Loading…</div>;
}

// ---------- Quick search ----------
export function QuickSearch({
  value,
  onChange,
  placeholder = "Search",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="search-wrap">
      <Search />
      <input
        className="input"
        placeholder={placeholder}
        aria-label={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

// ---------- Dropdown menu ----------
const MENU_ITEMS = ".menu a[href], .menu button:not([disabled]), .menu [role=menuitem]";

/**
 * Keyboard and pointer dismissal for a dropdown menu (the `.menu` inside the returned ref's
 * element): a click outside or Escape closes it, Escape puts focus back on the button that opened
 * it, and the up / down arrows move between the menu's items (WCAG 2.1.1).
 */
export function useMenuDismiss<T extends HTMLElement = HTMLDivElement>(
  open: boolean,
  close: () => void,
) {
  const ref = useRef<T>(null);
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  }, [close]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      const root = ref.current;
      if (!root || !root.contains(document.activeElement)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
        (
          root.querySelector<HTMLElement>("[aria-expanded]") ??
          root.querySelector<HTMLElement>("button:not(.menu button)")
        )?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const items = Array.from(root.querySelectorAll<HTMLElement>(MENU_ITEMS));
      if (items.length === 0) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next =
        e.key === "ArrowDown"
          ? items[(at + 1) % items.length]
          : items[(at <= 0 ? items.length : at) - 1];
      next.focus();
    };
    document.addEventListener("mousedown", onDown);
    // Capture, so Escape closes the menu before a surrounding dialog sees it.
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return ref;
}

/**
 * Keyboard support for a `role="tablist"` (ARIA tabs pattern): Left/Right (and Up/Down) move to
 * the previous/next tab, Home/End to the first/last, wrapping around; the tab moved to is focused
 * and selected (clicked). Pair it with a roving tabIndex: 0 on the selected tab, -1 on the rest.
 */
export function onTabListKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
  const tabs = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])'),
  );
  const at = tabs.indexOf(e.target as HTMLElement);
  if (at === -1 || tabs.length === 0) return;
  const n = tabs.length;
  const next =
    e.key === "ArrowRight" || e.key === "ArrowDown"
      ? (at + 1) % n
      : e.key === "ArrowLeft" || e.key === "ArrowUp"
        ? (at - 1 + n) % n
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? n - 1
            : -1;
  if (next === -1) return;
  e.preventDefault();
  tabs[next].focus();
  tabs[next].scrollIntoView?.({ block: "nearest", inline: "nearest" });
  tabs[next].click();
}

export function Dropdown({ label, children }: { label: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useMenuDismiss(open, () => setOpen(false));
  const cleanLabel = typeof label === "string" ? label.replace(/\s*[▾▼⌄]+$/, "") : label;
  return (
    <div className="dropdown" ref={ref}>
      <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {cleanLabel}
        <ChevronDown size={15} />
      </button>
      {open && (
        <div className="menu" onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

// ---------- Sortable table ----------
export type Column<T> = {
  key: string;
  header: string;
  num?: boolean;
  sortable?: boolean;
  render: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number;
};

export function DataTable<T>({
  columns,
  rows,
  onRowClick,
  rowKey,
  emptyMessage,
}: {
  columns: Column<T>[];
  rows: T[];
  onRowClick?: (row: T) => void;
  rowKey: (row: T, i: number) => string;
  emptyMessage?: string;
}) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [dir, setDir] = useState<1 | -1>(1);

  if (rows.length === 0) return <EmptyState message={emptyMessage} />;

  let sorted = rows;
  const col = columns.find((c) => c.key === sortKey);
  if (col?.sortValue) {
    sorted = [...rows].sort((a, b) => {
      const av = col.sortValue!(a);
      const bv = col.sortValue!(b);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
  }

  const toggleSort = (c: Column<T>) => {
    if (!c.sortable) return;
    if (sortKey === c.key) setDir((d) => (d === 1 ? -1 : 1));
    else {
      setSortKey(c.key);
      setDir(1);
    }
  };

  return (
    <div className="table-wrap">
      <table className="tbl">
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                className={`${c.num ? "num" : ""} ${c.sortable ? "sortable" : ""}`}
                onClick={() => toggleSort(c)}
              >
                {c.header}
                {c.sortable && sortKey === c.key && (
                  <span className="arrow"> {dir === 1 ? "▲" : "▼"}</span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, i) => (
            <tr key={rowKey(row, i)} onClick={() => onRowClick?.(row)}>
              {columns.map((c) => (
                <td key={c.key} className={c.num ? "num" : ""}>
                  {c.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- Simple pagination footer (client-side) ----------
export function PaginationFooter({
  page,
  pageCount,
  pageSize,
  total,
  onPage,
  onPageSize,
}: {
  page: number;
  pageCount: number;
  pageSize: number;
  total: number;
  onPage: (p: number) => void;
  onPageSize: (n: number) => void;
}) {
  return (
    <div className="pagination">
      <span>{total} records</span>
      <div className="spacer" />
      <span style={{ marginRight: 8 }}>Items per page:</span>
      <select
        className="select"
        aria-label="Items per page"
        style={{ height: 32 }}
        value={pageSize}
        onChange={(e) => onPageSize(Number(e.target.value))}
      >
        {[15, 30, 50, 100].map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
      <button className="page-btn" disabled={page <= 1} onClick={() => onPage(1)}>
        «
      </button>
      <button className="page-btn" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        ‹
      </button>
      <span style={{ margin: "0 4px" }}>
        Page {page} of {pageCount || 1}
      </span>
      <button className="page-btn" disabled={page >= pageCount} onClick={() => onPage(page + 1)}>
        ›
      </button>
      <button className="page-btn" disabled={page >= pageCount} onClick={() => onPage(pageCount)}>
        »
      </button>
    </div>
  );
}
