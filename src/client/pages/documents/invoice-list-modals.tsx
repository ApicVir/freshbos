// Dialogs for the invoice list (src/client/pages/invoices.tsx): Export Invoices and bulk Mark as Paid.
import { useState } from "react";
import { Field, Modal } from "../../components/form-bits";
import { DatePicker, Select } from "../../components/inputs";
import { PAYMENT_METHODS } from "../forms";
import { EXPORT_PRESETS, exportPresetRange } from "./invoice-list";
import type { ExportPreset } from "./invoice-list";

/**
 * Export Invoices (FreshBooks: choose a date range and a currency, then Download CSV). Active and
 * archived invoices issued in the range, in that currency.
 */
export function ExportInvoicesModal({
  today,
  currencies,
  defaultCurrency,
  onExport,
  onClose,
}: {
  today: string;
  currencies: string[];
  defaultCurrency: string;
  onExport: (opts: { from: string; to: string; currency: string }) => void;
  onClose: () => void;
}) {
  const [preset, setPreset] = useState<ExportPreset>("thisYear");
  const [custom, setCustom] = useState({ from: today.slice(0, 4) + "-01-01", to: today });
  const [currency, setCurrency] = useState(defaultCurrency.toUpperCase());
  const range = exportPresetRange(preset, today, custom);
  const invalid = preset === "custom" && (!custom.from || !custom.to || custom.from > custom.to);
  return (
    <Modal
      title="Export Invoices"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={invalid}
            onClick={() => onExport({ ...range, currency })}
          >
            Download CSV
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        Active and archived invoices issued in this range.
      </p>
      <Field label="Date Range">
        <Select
          value={preset}
          options={EXPORT_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
          onChange={(v) => setPreset(v as ExportPreset)}
        />
      </Field>
      {preset === "custom" ? (
        <div style={{ display: "flex", gap: 12 }}>
          <Field label="From">
            <DatePicker
              value={custom.from}
              onChange={(from) => setCustom((c) => ({ ...c, from }))}
            />
          </Field>
          <Field label="To">
            <DatePicker value={custom.to} onChange={(to) => setCustom((c) => ({ ...c, to }))} />
          </Field>
        </div>
      ) : (
        <p className="muted">
          {range.from} – {range.to}
        </p>
      )}
      {invalid && <p className="error">The start date must be on or before the end date.</p>}
      <Field label="Currency">
        <Select
          value={currency}
          options={currencies.map((c) => ({ value: c, label: c }))}
          onChange={setCurrency}
        />
      </Field>
    </Modal>
  );
}

/** Bulk Mark as Paid: the payment date and method for every selected invoice's outstanding balance. */
export function BulkMarkPaidModal({
  count,
  today,
  issueDates = [],
  onConfirm,
  onClose,
}: {
  count: number;
  today: string;
  /** The invoices' issue dates: a payment dated before one of them is pointed out. */
  issueDates?: Array<string | null | undefined>;
  onConfirm: (opts: { date: string; method: string }) => void | Promise<void>;
  onClose: () => void;
}) {
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState("Bank Transfer");
  const [busy, setBusy] = useState(false);
  const early = issueDates.filter((d) => d && date && date < d.slice(0, 10)).length;
  return (
    <Modal
      title="Mark as Paid"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !date}
            onClick={async () => {
              if (
                early > 0 &&
                !window.confirm(
                  `The payment date is before the issue date of ${early} of these invoices. Record it anyway?`,
                )
              )
                return;
              setBusy(true);
              try {
                await onConfirm({ date, method });
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Recording…" : `Record ${count} payment(s)`}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0 }}>
        A payment for the outstanding balance is recorded on each of the {count} invoice(s).
      </p>
      <Field label="Payment Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      {early > 0 ? (
        <p className="muted" role="status" style={{ marginTop: 0, color: "#b45309" }}>
          This date is before the issue date of {early} of the selected invoice(s).
        </p>
      ) : null}
      <Field label="Payment Method">
        <Select value={method} options={PAYMENT_METHODS} onChange={setMethod} />
      </Field>
    </Modal>
  );
}
