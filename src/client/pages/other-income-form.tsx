import { useMemo, useState } from "react";
import { Check, X } from "lucide-react";
import {
  clientNameMap,
  useCreateResource,
  useOpenedVersion,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, GenericRow } from "../lib/api";
import { DecimalInput } from "../components/decimal-input";
import { useToast } from "../components/toast";
import { useToday } from "../lib/business";
import { fromMinor, toMinor } from "../../shared/business";
import { currencyOptions, parseAmount, useBaseCurrency } from "./ops/shared";
import {
  DEFAULT_OTHER_INCOME_CATEGORY,
  categoryForSource,
  otherIncomeCategoryOptions,
  OTHER_INCOME_CSV_COLUMNS,
  otherIncomeTaxesOf,
  parseOtherIncomeCsv,
  pastOtherIncomeSources,
} from "./other-income";
import type { OtherIncomeImportRow } from "./other-income";
import { Modal } from "../components/form-bits";
import { parseCsv, readFileText } from "../lib/csv";
import type { OtherIncomeTax } from "./other-income";

const PAYMENT_METHODS = [
  "Check",
  "Bank Transfer",
  "Credit Card",
  "Debit",
  "PayPal",
  "Cash",
  "ACH",
  "Credit",
];

function rawOf(row: GenericRow | null): Record<string, unknown> {
  const raw = row?.rawJson as unknown;
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Record or edit an other-income entry (Payments → Other Income). Mounted per entry (keyed by its
 * id), so the version it sends back is the one this entry had when the form opened (#362).
 */
export function OtherIncomeForm({
  row,
  entries,
  onClose,
}: {
  /** The entry being edited, or null for a new one. */
  row: GenericRow | null;
  /** Every other-income entry: its past sources and the categories in use. */
  entries: GenericRow[];
  onClose: () => void;
}) {
  const toast = useToast();
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const create = useCreateResource("otherIncomes");
  const update = useUpdateResource("otherIncomes");
  const opened = useOpenedVersion("otherIncomes", row?.sourceId);
  const taxesQuery = useResourceList<GenericRow & { name?: string | null; amount?: string | null }>(
    "taxes",
  );
  const clientsQuery = useResourceList<ClientRow>("clients");
  const clientNames = useMemo(() => clientNameMap(clientsQuery.data), [clientsQuery.data]);
  const pastSources = useMemo(
    () => pastOtherIncomeSources(entries.filter((e) => e.sourceId !== row?.sourceId)),
    [entries, row?.sourceId],
  );

  const raw = rawOf(row);
  const rowRecord = (row ?? {}) as Record<string, unknown>;
  const initialCategory = String(
    rowRecord.categoryName ?? raw.category_name ?? raw.categoryName ?? "",
  );
  const initialTaxes = otherIncomeTaxesOf(rowRecord.taxesJson ?? raw.taxes);
  const [source, setSource] = useState(() =>
    String(rowRecord.sourceName ?? row?.title ?? raw.source ?? ""),
  );
  const [category, setCategory] = useState(() => initialCategory || DEFAULT_OTHER_INCOME_CATEGORY);
  const [date, setDate] = useState(() => String(row?.issueDate ?? raw.date ?? today));
  const [method, setMethod] = useState(() =>
    String(row?.type ?? raw.payment_type ?? "Bank Transfer"),
  );
  const [amount, setAmount] = useState(() => (row ? String(row.amount ?? "") : ""));
  const [currency, setCurrency] = useState(() => row?.currencyCode || baseCurrency);
  const [note, setNote] = useState(() => String(rowRecord.note ?? raw.note ?? ""));
  const [clientId, setClientId] = useState(() =>
    String(rowRecord.clientSourceId ?? raw.clientid ?? ""),
  );
  // One tax is edited here (FreshBooks' "Tax Amount"); further taxes (from an import) are kept.
  const [taxName, setTaxName] = useState(() => initialTaxes[0]?.name ?? "");
  const [taxPercent, setTaxPercent] = useState<string | null>(
    () => initialTaxes[0]?.percent ?? null,
  );
  const [taxAmount, setTaxAmount] = useState(() => initialTaxes[0]?.amount ?? "");
  const extraTaxes = initialTaxes.slice(1);

  const taxOptions = useMemo(
    () =>
      (taxesQuery.data ?? [])
        .map((t) => ({
          name: String(t.name ?? t.title ?? "").trim(),
          percent: parseAmount(t.amount ?? (t as { rate?: string | null }).rate ?? null),
        }))
        .filter((t) => t.name),
    [taxesQuery.data],
  );
  const taxChoices = useMemo(() => {
    const list = [...taxOptions];
    if (taxName && !list.some((t) => t.name === taxName))
      list.unshift({ name: taxName, percent: parseAmount(taxPercent) });
    return list;
  }, [taxOptions, taxName, taxPercent]);
  const categories = otherIncomeCategoryOptions(
    category,
    entries.map((e) => (e as { categoryName?: string | null }).categoryName),
  );

  /** The tax a rate gives on a tax-inclusive amount: amount × rate / (100 + rate). */
  const suggestedTax = (() => {
    const amt = parseAmount(amount);
    const pct = parseAmount(taxPercent);
    if (amt === null || pct === null || pct <= 0) return null;
    return fromMinor(Math.round((toMinor(amt) * pct) / (100 + pct))).toFixed(2);
  })();

  const pending = create.isPending || update.isPending;

  const save = async () => {
    const amt = parseAmount(amount);
    if (!source.trim() || amt === null || amt <= 0) {
      toast("Please enter an income source and an amount greater than zero", "error");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      toast("Please enter the date the income was received", "error");
      return;
    }
    const taxes: OtherIncomeTax[] = [];
    if (taxName) {
      const typed = taxAmount.trim() ? parseAmount(taxAmount) : parseAmount(suggestedTax);
      if (typed === null || typed < 0) {
        toast("Please enter the tax amount", "error");
        return;
      }
      if (typed > 0)
        taxes.push({
          name: taxName,
          percent: taxPercent,
          amount: fromMinor(toMinor(typed)).toFixed(2),
        });
    }
    taxes.push(...extraTaxes);
    const taxMinor = taxes.reduce((n, t) => n + toMinor(Number(t.amount)), 0);
    if (taxMinor > toMinor(amt)) {
      toast("The tax can't be more than the amount, which includes it", "error");
      return;
    }
    const body = {
      sourceName: source.trim(),
      categoryName: category,
      paymentType: method,
      date,
      amount: fromMinor(toMinor(amt)).toFixed(2),
      currencyCode: currency,
      taxes,
      clientSourceId: clientId || null,
      note: note.trim(),
    };
    try {
      if (row) {
        await update.mutateAsync({
          sourceId: row.sourceId,
          body,
          expectedVersion: opened.current,
        });
        toast("Other income updated", "success");
      } else {
        await create.mutateAsync(body);
        toast("Other income recorded", "success");
      }
    } catch (err) {
      toast(`Could not save income: ${(err as Error).message}`, "error");
      return;
    }
    onClose();
  };

  return (
    <div
      className="card pad"
      style={{
        background: "#f8fafc",
        border: "2px solid var(--ui-green)",
        borderRadius: 8,
        padding: "14px 16px",
        marginBottom: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 10,
        }}
      >
        <strong style={{ color: "var(--ui-navy)", fontSize: 13.5 }}>
          {row ? "Edit Other Income" : "Record New Other Income"}
        </strong>
        <button type="button" className="btn ghost sm" aria-label="Close" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="other-income-fields">
        <div className="field">
          <label htmlFor="oi-source">Source</label>
          <input
            id="oi-source"
            type="text"
            className="input"
            placeholder="e.g. Example Shop"
            list="oi-past-sources"
            autoComplete="off"
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              // A source used before brings the category it was last recorded under.
              const previous = categoryForSource(pastSources, e.target.value);
              if (previous && !row) setCategory(previous);
            }}
          />
          <datalist id="oi-past-sources">
            {pastSources.map((p) => (
              <option key={p.source} value={p.source} />
            ))}
          </datalist>
        </div>
        <div className="field">
          <label htmlFor="oi-category">Category</label>
          <select
            id="oi-category"
            className="select"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="oi-date">Date</label>
          <input
            id="oi-date"
            type="date"
            className="input"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="oi-method">Payment Method</label>
          <select
            id="oi-method"
            className="select"
            value={method}
            onChange={(e) => setMethod(e.target.value)}
          >
            {(PAYMENT_METHODS.includes(method)
              ? PAYMENT_METHODS
              : [method, ...PAYMENT_METHODS]
            ).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="oi-note">Notes</label>
          <input
            id="oi-note"
            type="text"
            className="input"
            placeholder="Internal notes…"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="oi-client">Client</label>
          <select
            id="oi-client"
            className="select"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
          >
            <option value="">No client</option>
            {clientId && !clientNames.has(clientId) ? (
              <option value={clientId}>Client {clientId}</option>
            ) : null}
            {[...clientNames.entries()]
              .sort((a, b) => a[1].localeCompare(b[1]))
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </select>
        </div>
        <div className="field">
          <label>Amount ({currency})</label>
          <div style={{ display: "flex", gap: 4 }}>
            <DecimalInput
              className="input"
              aria-label={`Amount (${currency})`}
              style={{ textAlign: "right", flex: 1, minWidth: 0 }}
              placeholder="0.00"
              value={amount}
              onValueChange={(_, text) => setAmount(text)}
            />
            <select
              className="select"
              aria-label="Currency"
              style={{ width: 74, padding: "0 4px", flex: "none" }}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {currencyOptions(currency, baseCurrency).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="oi-tax">Tax</label>
          <select
            id="oi-tax"
            className="select"
            value={taxName}
            onChange={(e) => {
              const t = taxChoices.find((x) => x.name === e.target.value);
              setTaxName(e.target.value);
              setTaxPercent(t?.percent != null ? String(t.percent) : null);
              setTaxAmount("");
            }}
          >
            <option value="">No tax</option>
            {taxChoices.map((t) => {
              // The entry's own tax shows the rate it was recorded with.
              const pct = t.name === taxName ? parseAmount(taxPercent) : t.percent;
              return (
                <option key={t.name} value={t.name}>
                  {t.name}
                  {pct !== null ? ` (${pct}%)` : ""}
                </option>
              );
            })}
          </select>
          {extraTaxes.length > 0 ? (
            <span className="faint" style={{ fontSize: 12 }}>
              Also: {extraTaxes.map((t) => `${t.name} ${t.amount}`).join(", ")}
            </span>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor="oi-tax-amount">Tax Amount</label>
          <DecimalInput
            id="oi-tax-amount"
            className="input"
            style={{ textAlign: "right" }}
            disabled={!taxName}
            placeholder={taxName ? (suggestedTax ?? "0.00") : "—"}
            value={taxName ? taxAmount : ""}
            onValueChange={(_, text) => setTaxAmount(text)}
          />
        </div>
        <div style={{ display: "flex", gap: 6, alignSelf: "end" }}>
          <button
            type="button"
            className="btn primary sm"
            style={{ height: 36, padding: "0 14px" }}
            disabled={pending}
            onClick={() => void save()}
          >
            <Check size={14} /> Save
          </button>
          <button type="button" className="btn sm" style={{ height: 36 }} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
      <p className="faint" style={{ fontSize: 12, margin: "8px 0 0" }}>
        The amount includes any tax.
      </p>
    </div>
  );
}

/** 0 active, 2 archived, 1 deleted. */
export function otherIncomeVisibility(row: GenericRow): number {
  const r = row as { visibilityState?: number | null };
  const raw = rawOf(row);
  return Number(r.visibilityState ?? raw.vis_state ?? 0) || 0;
}

/** The list table's view: 0 active, 1 archived, 2 deleted (the server's 1 and 2 swapped). */
export function otherIncomeTableVisibility(row: GenericRow): number {
  const v = otherIncomeVisibility(row);
  return v === 2 ? 1 : v === 1 ? 2 : 0;
}

/** One entry as a CSV row, in the columns the import reads back. */
export function otherIncomeCsvRow(
  row: GenericRow,
  clientNames: Map<string, string>,
): Record<string, unknown> {
  const r = row as Record<string, unknown>;
  const raw = rawOf(row);
  const taxes = otherIncomeTaxesOf(r.taxesJson ?? raw.taxes);
  const clientId = String(r.clientSourceId ?? "");
  return {
    date: String(r.date ?? row.issueDate ?? ""),
    source: String(r.sourceName ?? row.title ?? ""),
    category: String(r.categoryName ?? raw.category_name ?? ""),
    client: clientId ? (clientNames.get(clientId) ?? "") : "",
    method: String(r.paymentType ?? row.type ?? ""),
    notes: String(r.note ?? ""),
    amount: String(row.amount ?? ""),
    taxName: taxes.map((t) => t.name).join("; "),
    taxPercent: taxes.map((t) => t.percent ?? "").join("; "),
    taxAmount: taxes.length
      ? fromMinor(taxes.reduce((n, t) => n + toMinor(Number(t.amount)), 0)).toFixed(2)
      : "",
    currency: row.currencyCode || "",
  };
}

/** Payments → More Actions → Import Other Income (CSV). Checks every row before importing any. */
export function ImportOtherIncomeCsvModal({
  clients,
  onClose,
}: {
  clients: ClientRow[];
  onClose: () => void;
}) {
  const toast = useToast();
  const baseCurrency = useBaseCurrency();
  const create = useCreateResource("otherIncomes");
  const [rows, setRows] = useState<OtherIncomeImportRow[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const clientList = useMemo(
    () => [...clientNameMap(clients).entries()].map(([sourceId, name]) => ({ sourceId, name })),
    [clients],
  );

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    let parsed: Array<Record<string, string>>;
    try {
      parsed = parseCsv(await readFileText(file));
    } catch (e) {
      setRows([]);
      setErrors([`Couldn't read "${file.name}": ${e instanceof Error ? e.message : String(e)}`]);
      return;
    }
    const result = parseOtherIncomeCsv(parsed, { baseCurrency, clients: clientList });
    setErrors(result.problems);
    setRows(result.problems.length ? [] : result.rows);
  };

  const runImport = async () => {
    setBusy(true);
    let ok = 0;
    try {
      for (const item of rows) {
        try {
          await create.mutateAsync(item);
          ok++;
        } catch (err) {
          toast(
            `Imported ${ok} of ${rows.length} entries, then stopped: ${(err as Error).message}. Remove the imported rows before retrying.`,
            "error",
          );
          return;
        }
      }
      toast(`Imported ${ok} other income entr${ok === 1 ? "y" : "ies"}`, "success");
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Import Other Income (CSV)"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || rows.length === 0}
            onClick={() => void runImport()}
          >
            {busy ? "Importing…" : `Import ${rows.length} Entr${rows.length === 1 ? "y" : "ies"}`}
          </button>
        </>
      }
    >
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        Upload a CSV file with columns: <code>{OTHER_INCOME_CSV_COLUMNS.join(", ")}</code>. Date,
        source and amount are required; dates use <code>YYYY-MM-DD</code>, the amount includes any
        tax, and a client is matched by name. Export Other Income gives a file in this layout.
      </p>
      <input
        type="file"
        accept=".csv,text/csv"
        aria-label="CSV file"
        onChange={(e) => void handleFile(e.target.files?.[0])}
      />
      {errors.length > 0 && (
        <ul
          style={{
            margin: "8px 0 0",
            paddingLeft: 18,
            color: "var(--danger, #b91c1c)",
            fontSize: 12.5,
          }}
        >
          {errors.slice(0, 20).map((er) => (
            <li key={er}>{er}</li>
          ))}
          {errors.length > 20 && <li>…and {errors.length - 20} more</li>}
        </ul>
      )}
      {rows.length > 0 && (
        <div className="notice">Ready to import {rows.length} other income entries.</div>
      )}
    </Modal>
  );
}
