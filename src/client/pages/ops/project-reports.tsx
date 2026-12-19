// Projects → project → Reports (FreshBooks: a project's own reports): its time by team member and
// by service, its profitability, and the full Time Entry Details and Project Profitability reports
// for the project only.
import { Link } from "@tanstack/react-router";
import type { GenericRow } from "../../lib/api";
import { formatDuration, money } from "../../lib/format";
import { useCanRequest } from "../../lib/can";
import { entryIdentityId, entryServiceId } from "./projects";
import { timeBy } from "./project-services";
import type { ServiceTime } from "./project-services";

function TimeTable({
  caption,
  firstColumn,
  rows,
}: {
  caption: string;
  firstColumn: string;
  rows: Array<{ key: string; name: string; time: ServiceTime }>;
}) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>{caption}</h2>
      </div>
      {rows.length ? (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">{firstColumn}</th>
                <th scope="col" className="num">
                  Entries
                </th>
                <th scope="col" className="num">
                  Hours Logged
                </th>
                <th scope="col" className="num">
                  Unbilled Hours
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="cell-main">{r.name}</td>
                  <td className="num">{r.time.entries}</td>
                  <td className="num" style={{ fontWeight: 600 }}>
                    {formatDuration(r.time.loggedSeconds)}
                  </td>
                  <td className="num">{formatDuration(r.time.unbilledSeconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted" style={{ padding: "0 16px 16px", margin: 0 }}>
          No time logged to this project yet.
        </p>
      )}
    </section>
  );
}

export function ProjectReports({
  projectId,
  entries,
  memberName,
  serviceName,
  currency,
  billedAmount,
  expenseTotal,
  expenseCount,
}: {
  projectId: string;
  entries: GenericRow[];
  memberName: (id: string, entry: GenericRow) => string;
  serviceName: (id: string, entry: GenericRow) => string;
  currency: string;
  billedAmount: number;
  expenseTotal: number;
  expenseCount: number;
}) {
  const can = useCanRequest();
  const canReports = can("GET", "/api/reports/time-entry-details");
  const grouped = (
    keyOf: (e: GenericRow) => string,
    name: (id: string, e: GenericRow) => string,
  ) => {
    const first = new Map<string, GenericRow>();
    for (const e of entries) if (!first.has(keyOf(e))) first.set(keyOf(e), e);
    return [...timeBy(entries, keyOf).entries()]
      .map(([key, time]) => ({ key, name: name(key, first.get(key) ?? ({} as GenericRow)), time }))
      .sort((x, y) => y.time.loggedSeconds - x.time.loggedSeconds || x.name.localeCompare(y.name));
  };
  const byMember = grouped(entryIdentityId, memberName);
  const byService = grouped(entryServiceId, serviceName);
  const profit = Math.round((billedAmount - expenseTotal) * 100) / 100;
  const search = { project: projectId, preset: "allTime" } as never;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section className="card pad">
        <h2 style={{ marginTop: 0, fontSize: 17 }}>Profitability</h2>
        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
            gap: 12,
            margin: 0,
          }}
        >
          <div>
            <dt className="muted" style={{ fontSize: 12.5 }}>
              Billed
            </dt>
            <dd style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
              {money(billedAmount, currency)}
            </dd>
          </div>
          <div>
            <dt className="muted" style={{ fontSize: 12.5 }}>
              Expenses ({expenseCount})
            </dt>
            <dd style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
              {money(expenseTotal, currency)}
            </dd>
          </div>
          <div>
            <dt className="muted" style={{ fontSize: 12.5 }}>
              Profit
            </dt>
            <dd
              style={{
                margin: 0,
                fontSize: 18,
                fontWeight: 600,
                color: profit < 0 ? "var(--red)" : undefined,
              }}
            >
              {money(profit, currency)}
            </dd>
          </div>
        </dl>
        {canReports ? (
          <p style={{ margin: "14px 0 0", display: "flex", gap: 16, flexWrap: "wrap" }}>
            <Link
              to="/reports/$reportId"
              params={{ reportId: "time-entry-details" }}
              search={search}
            >
              Time Entry Details report
            </Link>
            <Link
              to="/reports/$reportId"
              params={{ reportId: "project-profitability" }}
              search={search}
            >
              Project Profitability report
            </Link>
          </p>
        ) : null}
      </section>
      <TimeTable caption="Time by Team Member" firstColumn="Team Member" rows={byMember} />
      <TimeTable caption="Time by Service" firstColumn="Service" rows={byService} />
    </div>
  );
}
