import { useMemo, useState } from "react";
import { Check, X } from "lucide-react";
import {
  useCreateResource,
  useOpenedVersion,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { GenericRow } from "../lib/api";
import { DecimalInput } from "../components/decimal-input";
import { useToast } from "../components/toast";
import { useToday } from "../lib/business";
import { fromMinor, toMinor } from "../../shared/business";
import { currencyOptions, parseAmount, useBaseCurrency } from "./ops/shared";
import {
  DEFAULT_OTHER_INCOME_CATEGORY,
  otherIncomeCategoryOptions,
  otherIncomeTaxesOf,
} from "./other-income";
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
  onClose,
}: {
  /** The entry being edited, or null for a new one. */
  row: GenericRow | null;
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
  const categories = otherIncomeCategoryOptions(category);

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
            value={source}
            onChange={(e) => setSource(e.target.value)}
          />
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
