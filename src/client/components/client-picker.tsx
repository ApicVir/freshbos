/**
 * The client dropdown for large books (#492): it searches clients on the server as you type
 * (GET /api/clients/pick) instead of listing every client, and shows the chosen client by id. Same
 * look and keyboard support as Combobox (src/client/components/inputs.tsx, #417/#440): arrows,
 * Home/End, Enter picks, Escape or Tab closes, focus goes back to the trigger.
 */
import { useMemo, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useClientSearch, usePickedClient } from "../lib/client-picker";
import type { PickedClient } from "../lib/client-picker";
import { useDebouncedValue } from "../lib/use-debounced-value";
import { useListboxId, useListboxKeys, useOutside } from "./inputs";
import type { Option } from "./inputs";

type Item =
  | { kind: "option"; value: string; label: string }
  | { kind: "client"; value: string; label: string; sublabel?: string; client: PickedClient }
  | { kind: "create"; value: "__create__"; label: string };

export function ClientPicker({
  value,
  onChange,
  placeholder = "Select a client…",
  options = [],
  createLabel,
  onCreate,
  includeArchived,
  ariaLabel,
  id,
  disabled,
  limit = 20,
}: {
  /** The chosen client's id (or one of `options`' values; "" for none). */
  value: string;
  /** The picked id, with the client's row when a client was picked. */
  onChange: (value: string, client?: PickedClient) => void;
  placeholder?: string;
  /** Fixed choices listed before the clients ("All clients", "No client"…). */
  options?: Option[];
  createLabel?: string;
  onCreate?: () => void;
  /** Archived clients too (a filter over older records). */
  includeArchived?: boolean;
  ariaLabel?: string;
  /** The trigger's id (for a <label htmlFor>). */
  id?: string;
  disabled?: boolean;
  limit?: number;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useOutside(open, () => setOpen(false));
  const listId = useListboxId();
  const search = useDebouncedValue(q, 200);
  const results = useClientSearch(search, { enabled: open, limit, includeArchived });
  const chosen = usePickedClient(
    value && !options.some((o) => o.value === value) ? value : undefined,
  );
  const fixed = options.find((o) => o.value === value);
  const label = fixed?.label ?? chosen?.name ?? (value ? "…" : "");

  const items = useMemo<Item[]>(() => {
    const s = q.trim().toLowerCase();
    const list: Item[] = options
      .filter((o) => !s || o.label.toLowerCase().includes(s))
      .map((o) => ({ kind: "option", value: o.value, label: o.label }));
    for (const c of results.data ?? [])
      list.push({
        kind: "client",
        value: c.sourceId,
        label: c.name,
        sublabel: c.email && c.email !== c.name ? c.email : undefined,
        client: c,
      });
    if (createLabel && onCreate) list.push({ kind: "create", value: "__create__", label: "" });
    return list;
  }, [options, results.data, q, createLabel, onCreate]);

  const pick = (item: Item) => {
    setOpen(false);
    setQ("");
    if (item.kind === "create") onCreate?.();
    else if (item.kind === "client") onChange(item.value, item.client);
    else onChange(item.value);
  };

  const kb = useListboxKeys({
    open,
    setOpen,
    items,
    onPick: pick,
    selectedIndex: items.findIndex((i) => i.kind !== "create" && i.value === value),
  });
  const choices = items.filter((i) => i.kind !== "create").length;
  const loading = results.isFetching && !results.data;

  return (
    <div className="ctl" ref={ref} onKeyDown={kb.onKeyDown}>
      <button
        type="button"
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        id={id}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <span className={`val ${label ? "" : "placeholder"}`}>{label || placeholder}</span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="ctl-pop">
          <div className="ctl-search">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search clients…"
              role="combobox"
              aria-label="Search clients"
              aria-expanded
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            />
          </div>
          <div id={listId} role="listbox" ref={kb.listRef} aria-busy={results.isFetching}>
            {choices === 0 && (
              <div className="ctl-empty" role="status">
                {loading ? "Searching…" : "No matches"}
              </div>
            )}
            {items.map((item, idx) =>
              item.kind === "create" ? (
                <div
                  key="__create__"
                  id={`${listId}-${idx}`}
                  data-idx={idx}
                  role="option"
                  aria-selected={false}
                  className={`ctl-opt ${kb.active === idx ? "active" : ""}`}
                  style={{ color: "var(--accent)", fontWeight: 600 }}
                  onMouseEnter={() => kb.setActive(idx)}
                  onClick={() => pick(item)}
                >
                  + {createLabel}
                </div>
              ) : (
                <div
                  key={`${item.kind}:${item.value}`}
                  id={`${listId}-${idx}`}
                  data-idx={idx}
                  role="option"
                  aria-selected={item.value === value}
                  className={`ctl-opt ${item.value === value ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                  onMouseEnter={() => kb.setActive(idx)}
                  onClick={() => pick(item)}
                >
                  <span>
                    {item.label}
                    {item.kind === "client" && item.sublabel && (
                      <span className="faint" style={{ marginLeft: 6, fontSize: 12 }}>
                        {item.sublabel}
                      </span>
                    )}
                  </span>
                  {item.value === value && <Check size={15} className="check" aria-hidden="true" />}
                </div>
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}
