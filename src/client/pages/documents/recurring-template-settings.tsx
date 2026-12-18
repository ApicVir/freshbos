/**
 * "Recurring Template Settings" in the invoice editor's settings panel: how often, how many, the
 * payment terms and what happens to each invoice. With `onToggle` it starts with FreshBooks' "Make
 * Recurring" switch (a new invoice), and shows the rest only when it's on.
 */
import { useId } from "react";
import { Toggle } from "../../components/inputs";
import { RecurringScheduleFields } from "../recurring-schedule";
import type { TemplateSettingsValues } from "./recurring-template";

export function RecurringTemplateSettings({
  value,
  onChange,
  enabled = true,
  onToggle,
  showStatus = false,
}: {
  value: TemplateSettingsValues;
  onChange: (v: TemplateSettingsValues) => void;
  enabled?: boolean;
  onToggle?: (on: boolean) => void;
  showStatus?: boolean;
}) {
  const id = useId();
  const set = <K extends keyof TemplateSettingsValues>(k: K, v: TemplateSettingsValues[K]) =>
    onChange({ ...value, [k]: v });
  const label = { display: "flex", gap: 8, alignItems: "center", fontWeight: 400 } as const;
  return (
    <div
      style={{
        padding: "14px 18px",
        borderBottom: "1px solid #f1f5f9",
        display: "grid",
        gap: 12,
        fontSize: 13,
      }}
    >
      {onToggle ? (
        <Toggle
          checked={enabled}
          onChange={onToggle}
          label={<span style={{ fontWeight: 600 }}>Make Recurring</span>}
        />
      ) : null}
      {enabled ? (
        <>
          <RecurringScheduleFields
            value={value.schedule}
            onChange={(s) => set("schedule", s)}
            noun="invoice"
            allowUntil={false}
          />
          <div className="field">
            <label htmlFor={`${id}-due`}>Payment due (days after issue)</label>
            <input
              id={`${id}-due`}
              className="input"
              type="number"
              min={0}
              max={365}
              step={1}
              value={value.dueOffsetDays}
              onChange={(e) => set("dueOffsetDays", e.target.value.replaceAll(/[^0-9]/g, ""))}
            />
          </div>
          <div
            role="radiogroup"
            aria-label="When an invoice is created"
            style={{ display: "grid", gap: 6 }}
          >
            <span style={{ fontWeight: 600 }}>When an invoice is created</span>
            <label style={label}>
              <input
                type="radio"
                name={`${id}-send`}
                checked={value.sendEmail}
                onChange={() => set("sendEmail", true)}
              />
              Email it to the client automatically
            </label>
            <label style={label}>
              <input
                type="radio"
                name={`${id}-send`}
                checked={!value.sendEmail}
                onChange={() => set("sendEmail", false)}
              />
              Save it as a draft for me to review and send
            </label>
            <label style={label}>
              <input
                type="checkbox"
                checked={value.sendEmail && value.includePdf}
                disabled={!value.sendEmail}
                onChange={(e) => set("includePdf", e.target.checked)}
              />
              Attach the invoice PDF to the email
            </label>
            <label style={label}>
              <input
                type="checkbox"
                checked={value.autoBill}
                onChange={(e) => set("autoBill", e.target.checked)}
              />
              Charge the client's saved card automatically
            </label>
          </div>
          {showStatus ? (
            <div className="field">
              <label htmlFor={`${id}-status`}>Status</label>
              <select
                id={`${id}-status`}
                className="select"
                value={value.status}
                onChange={(e) => set("status", e.target.value)}
              >
                <option value="Active">Active</option>
                <option value="Paused">Paused</option>
                {/^(active|paused)$/i.test(value.status) ? null : (
                  <option value={value.status}>{value.status}</option>
                )}
              </select>
            </div>
          ) : null}
          <div className="muted" style={{ fontSize: 12 }}>
            Each invoice is created early on its issue date (business time zone). Use ::month::,
            ::quarter:: and ::year:: in lines, notes and terms to name the period.
          </div>
        </>
      ) : null}
    </div>
  );
}
