// Projects → project: Team rates (#559, #578) and service hour budgets (#578).
// Team rates are each member's billable and cost rate on this project. FreshBooks: "The new rates
// will apply to the current project only". Only owners and admins see or change them.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Modal } from "../../components/form-bits";
import { DecimalInput } from "../../components/decimal-input";
import { MoneyInput } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { money } from "../../lib/format";
import { projectServiceBudgets } from "../../../shared/project-settings";
import { checkedHourlyRate } from "../../../shared/money";
import type { GenericRow } from "../../lib/api";

export type ProjectTeamRateRow = {
  userSourceId: string;
  name: string;
  status: string;
  assigned: boolean;
  profileBillableRate: number;
  profileCostRate: number;
  billableRate: number | null;
  costRate: number | null;
};

const rateText = (v: number | null) => (v !== null && v > 0 ? String(v) : "");

/** The rates to send: only rows whose billable or cost rate changed (blank = profile rate). */
export function changedTeamRates(
  rows: ProjectTeamRateRow[],
  edits: Record<string, { billable: string; cost: string }>,
): Array<{ userSourceId: string; billableRate: string | null; costRate: string | null }> {
  const out: Array<{ userSourceId: string; billableRate: string | null; costRate: string | null }> =
    [];
  for (const r of rows) {
    const e = edits[r.userSourceId];
    if (!e) continue;
    const billable = e.billable.trim();
    const cost = e.cost.trim();
    const same = (text: string, v: number | null) =>
      (Number(text || 0) || 0) === (v !== null && v > 0 ? v : 0);
    if (same(billable, r.billableRate) && same(cost, r.costRate)) continue;
    out.push({
      userSourceId: r.userSourceId,
      billableRate: billable || null,
      costRate: cost || null,
    });
  }
  return out;
}

export function ProjectTeamRatesModal({
  projectId,
  projectTitle,
  currency,
  onClose,
}: {
  projectId: string;
  projectTitle: string;
  currency: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["project-team-rates", projectId],
    queryFn: async () => {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/team-rates`, {
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => ({}))) as {
        data?: ProjectTeamRateRow[];
        error?: string;
      };
      if (!res.ok) throw new Error(json.error || "Couldn't load team rates");
      return json.data ?? [];
    },
  });
  const rows = q.data ?? [];
  const [edits, setEdits] = useState<Record<string, { billable: string; cost: string }>>({});
  const [saving, setSaving] = useState(false);
  const valueOf = (r: ProjectTeamRateRow) =>
    edits[r.userSourceId] ?? { billable: rateText(r.billableRate), cost: rateText(r.costRate) };
  const edit = (r: ProjectTeamRateRow, field: "billable" | "cost", v: string) =>
    setEdits((s) => ({ ...s, [r.userSourceId]: { ...valueOf(r), [field]: v } }));

  const save = async () => {
    const rates = changedTeamRates(rows, edits);
    for (const r of rates) {
      for (const [value, label] of [
        [r.billableRate, "the billable rate"],
        [r.costRate, "the cost rate"],
      ] as const) {
        const checked = checkedHourlyRate(value, label, { allowZero: false });
        if ("error" in checked) {
          toast(checked.error, "error");
          return;
        }
      }
    }
    if (rates.length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}/team-rates`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rates }),
    }).catch(() => null);
    const data = resp ? await resp.json().catch(() => ({})) : {};
    setSaving(false);
    if (!resp?.ok || data?.ok === false) {
      toast(data?.error || "Team rates not saved", "error");
      return;
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["project-team-rates", projectId] }),
      qc.invalidateQueries({ queryKey: ["resource", "projects"] }),
      qc.invalidateQueries({ queryKey: ["resources", "projects"] }),
      qc.invalidateQueries({ queryKey: ["resources", "timeEntries"] }),
    ]);
    toast("Team rates saved for this project", "success");
    onClose();
  };

  return (
    <Modal
      title={`Team rates — ${projectTitle}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving || q.isLoading}
            onClick={save}
          >
            {saving ? "Saving…" : "Save Rates"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Rates for this project only. The billable rate values time on projects billed at "Team
        member rates": a change re-prices this project's time that isn't invoiced yet, and time
        already on an invoice keeps its rate. The cost rate is what Project Profitability subtracts
        as labour. Leave a field blank to use the rate on the member's profile.
      </p>
      {q.isLoading ? (
        <p className="muted">Loading…</p>
      ) : q.error ? (
        <p className="muted">{(q.error as Error).message}</p>
      ) : rows.length === 0 ? (
        <p className="muted">No team members on this project yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>Team Member</th>
                <th>Billable Rate ({currency}/hr)</th>
                <th>Cost Rate ({currency}/hr)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const v = valueOf(r);
                return (
                  <tr key={r.userSourceId} style={{ cursor: "default" }}>
                    <td className="cell-main">
                      {r.name}
                      {r.assigned ? null : (
                        <div className="muted" style={{ fontSize: 12 }}>
                          Logged time, not on the team
                        </div>
                      )}
                    </td>
                    <td>
                      <MoneyInput
                        value={v.billable}
                        onChange={(x) => edit(r, "billable", x)}
                        currency={currency}
                        ariaLabel={`Billable rate for ${r.name}`}
                        placeholder={
                          r.billableRate === 0
                            ? "No member rate"
                            : r.profileBillableRate > 0
                              ? `Profile: ${money(r.profileBillableRate, currency)}`
                              : "No rate"
                        }
                      />
                    </td>
                    <td>
                      <MoneyInput
                        value={v.cost}
                        onChange={(x) => edit(r, "cost", x)}
                        currency={currency}
                        ariaLabel={`Cost rate for ${r.name}`}
                        placeholder={
                          r.costRate === 0
                            ? "No cost rate"
                            : r.profileCostRate > 0
                              ? `Profile: ${money(r.profileCostRate, currency)}`
                              : "No rate"
                        }
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

/** Service hour budgets: `{ serviceSourceId: hours }` from the typed fields (blank = no budget). */
export function serviceBudgetsBody(edits: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, text] of Object.entries(edits)) {
    const n = Number(text.trim() || 0);
    if (Number.isFinite(n) && n > 0) out[id] = Math.round(n * 100) / 100;
  }
  return out;
}

export function ServiceBudgetsModal({
  project,
  services,
  onSave,
  saving,
  onClose,
}: {
  project: GenericRow;
  services: Array<{ id: string; name: string }>;
  onSave: (budgets: Record<string, number>) => Promise<void>;
  saving: boolean;
  onClose: () => void;
}) {
  const [edits, setEdits] = useState<Record<string, string>>(() => {
    const current = projectServiceBudgets(project);
    return Object.fromEntries(
      services.map((s) => [s.id, current[s.id] ? String(current[s.id]) : ""]),
    );
  });
  return (
    <Modal
      title="Service hour budgets"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={() => onSave(serviceBudgetsBody(edits))}
          >
            {saving ? "Saving…" : "Save Budgets"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        The hours you expect each service to take on this project. Services & Rates shows the hours
        logged against each budget. Leave a service blank for no budget.
      </p>
      <div style={{ display: "grid", gap: 8 }}>
        {services.map((s) => (
          <label
            key={s.id}
            style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 13.5 }}
          >
            <span style={{ flex: 1 }}>{s.name}</span>
            <DecimalInput
              className="input"
              style={{ width: 120 }}
              aria-label={`Hours budget for ${s.name}`}
              placeholder="Hours"
              maxDecimals={2}
              maxIntegerDigits={6}
              value={edits[s.id] ?? ""}
              onValueChange={(_, text) => setEdits((e) => ({ ...e, [s.id]: text }))}
            />
          </label>
        ))}
      </div>
    </Modal>
  );
}
