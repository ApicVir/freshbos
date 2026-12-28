/**
 * "January 2026 changed after it was locked": the locked months whose reports give other figures than
 * when they were locked, with both figures. Shown on the Reports page and under the lock date.
 * Server: src/server/repositories/locked-months.ts.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LockedMonthChange } from "../../shared/locked-months";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { defaultLocale, formatDate, money } from "../lib/format";
import { useToast } from "./toast";

const PATH = "/api/reports/locked-months";
/** Under the reports' key, so a saved record, setting or import reloads it. */
const QUERY_KEY = ["report", "locked-months"] as const;

const monthName = (month: string) =>
  new Date(`${month}-15T12:00:00`).toLocaleDateString(defaultLocale() || undefined, {
    month: "long",
    year: "numeric",
  });

export function LockedMonthsNotice() {
  const can = useCanRequest();
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiGet<{ data: LockedMonthChange[]; version: string }>(PATH),
    enabled: can("GET", PATH),
  });
  const keep = useMutation({
    mutationFn: () => apiSend(PATH, "POST", { version: data?.version }),
    onSettled: () => qc.invalidateQueries({ queryKey: QUERY_KEY }),
    onError: (err) => toast(errorMessage(err, "Couldn't keep the new figures"), "error"),
  });

  const changes = data?.data ?? [];
  if (!changes.length) return null;
  const months = new Set(changes.map((c) => c.month));
  const canKeep = can("PUT", "/api/settings/accounting");
  return (
    <section
      className="notice warn no-print"
      aria-label="Locked months that changed"
      style={{ display: "grid", gap: 10, marginBottom: 20 }}
    >
      <strong>
        {months.size === 1
          ? `${monthName(changes[0]!.month)} changed after it was locked`
          : `${months.size} locked months changed after they were locked`}
      </strong>
      <span style={{ fontSize: 13.5 }}>
        The reports for {months.size === 1 ? "this month" : "these months"} no longer match the
        figures from when you locked your books. An import, an update to the app, or a change made
        while the books were unlocked can cause this.
      </span>
      <div style={{ display: "grid", gap: 8, maxHeight: 420, overflow: "auto" }}>
        {changes.map((c) => (
          <details key={`${c.month} ${c.currency}`} open={changes.length === 1}>
            <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: 13.5 }}>
              {monthName(c.month)} ({c.currency}),{" "}
              {c.keptAt ? `compared with ${formatDate(c.keptAt)}` : "every figure was zero before"}
            </summary>
            <table
              style={{
                width: "100%",
                maxWidth: 640,
                marginTop: 6,
                fontSize: 13,
                textAlign: "left",
              }}
            >
              <thead>
                <tr>
                  <th scope="col">Posted in the month</th>
                  {["When locked", "Now", "Difference"].map((heading) => (
                    <th key={heading} scope="col" style={{ textAlign: "right", paddingLeft: 10 }}>
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {c.figures.map((f, i) => (
                  <tr key={i}>
                    <td>{f.label}</td>
                    {[f.before, f.after, f.after - f.before].map((amount, column) => (
                      <td
                        key={column}
                        style={{
                          textAlign: "right",
                          paddingLeft: 10,
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {money(amount, c.currency)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        ))}
      </div>
      {canKeep ? (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 12px" }}>
          <button
            type="button"
            className="btn sm"
            disabled={keep.isPending}
            onClick={() => keep.mutate()}
          >
            Keep the new figures
          </button>
          <span style={{ fontSize: 13 }}>
            If the change is right. The old figures stay in the Audit Log.
          </span>
        </div>
      ) : null}
    </section>
  );
}
