import type { ReactNode } from "react";
import { X } from "lucide-react";
import { PageHeader } from "./ui";

export function Field({
  label,
  required,
  children,
  full,
}: {
  label: string;
  required?: boolean;
  children: ReactNode;
  full?: boolean;
}) {
  return (
    <div className={`field ${full ? "full" : ""}`}>
      <label className={required ? "req" : ""}>{label}</label>
      {children}
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  required,
  full,
  type = "text",
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  full?: boolean;
  type?: string;
  placeholder?: string;
}) {
  return (
    <Field label={label} required={required} full={full}>
      <input
        className="input"
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

export function FormShell({
  title,
  onCancel,
  onSave,
  saving,
  saveLabel = "Save",
  extraActions,
  children,
}: {
  title: string;
  onCancel: () => void;
  onSave: () => void;
  saving?: boolean;
  saveLabel?: string;
  extraActions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <PageHeader
        title={title}
        actions={
          <>
            <button className="btn" onClick={onCancel}>
              Cancel
            </button>
            {extraActions}
            <button className="btn primary" onClick={onSave} disabled={saving}>
              {saving ? "Saving…" : saveLabel}
            </button>
          </>
        }
      />
      <section className="card pad">{children}</section>
    </>
  );
}

export function Modal({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-x" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">{footer}</div>
      </div>
    </div>
  );
}
