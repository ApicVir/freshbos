/**
 * Reports → Audit Log: one timezone and format for every row, newest first by the real moment,
 * actor names, each change once, and a header that counts what the period holds.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { appEvents, estimates } from "../../db/schema";
import { AUDIT_LOG_MAX_ROWS, runReport } from "../repositories/reports";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp();
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
});
afterEach(() => app.close());

const ALL_TIME = { start: "2020-01-01", end: "2099-12-31" };

describe("Audit Log report", () => {
  it("shows every row in the business's timezone, newest first, with names, and no duplicates", async () => {
    const client = await app.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
    });
    const created = await app.request("POST", "/api/resources/estimates", {
      clientSourceId: client.json.data.sourceId,
      lines: [{ name: "Design", quantity: 1, unitCost: 100 }],
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.data.sourceId as string;
    // History imported from FreshBooks: "YYYY-MM-DD HH:MM:SS" in UTC, a FreshBooks user id.
    const est = app.db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get()!;
    app.db
      .update(estimates)
      .set({
        auditLogsJson: [
          ...(est.auditLogsJson as unknown[]),
          { event: "Sent", created_at: "2026-06-01 03:30:00", acting_userid: 42 },
        ],
      })
      .where(eq(estimates.sourceId, sourceId))
      .run();
    // An app event late in the evening (UTC 23:30 is 19:30 in New York): it must sort by the
    // moment, not by the text of a UTC timestamp.
    app.db
      .insert(appEvents)
      .values({
        type: "test.event",
        source: "test",
        payloadJson: {},
        receivedAt: "2026-06-01T02:00:00.000Z",
      })
      .run();

    const report = runReport(app.db, "audit-log", ALL_TIME);
    const rows = report.rows.map((r) => ({ at: r.label, action: r.cells[0], actor: r.cells[2] }));

    // One format: local "YYYY-MM-DD HH:MM", no seconds.
    for (const r of rows) expect(r.at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    // Newest first by the real moment.
    const imported = rows.find((r) => r.action === "Estimate Sent")!;
    const late = rows.find((r) => r.action === "test.event")!;
    expect(imported.at).toBe("2026-05-31 23:30");
    expect(late.at).toBe("2026-05-31 22:00");
    expect(rows.indexOf(imported)).toBeLessThan(rows.indexOf(late));
    const order = rows.map((r) => r.at);
    expect(order).toEqual([...order].sort().reverse());
    // Freshbos's own estimate history is the estimates.create event, not a second "Estimate Created".
    expect(rows.filter((r) => r.action === "estimates.create")).toHaveLength(1);
    expect(rows.some((r) => r.action === "Estimate Created")).toBe(false);
    expect(rows.find((r) => r.action === "estimates.create")!.actor).not.toMatch(/^User #/);
    expect(imported.actor).toBe("FreshBooks user #42");
    expect(report.subtitle).toContain(`(${rows.length} events recorded)`);
  });

  it("keeps to the chosen period and says when it shows only the latest rows", () => {
    const insert = (receivedAt: string, n = 1) => {
      for (let i = 0; i < n; i++)
        app.db
          .insert(appEvents)
          .values({ type: "test.bulk", source: "test", payloadJson: {}, receivedAt })
          .run();
    };
    insert("2025-03-10T12:00:00.000Z", 2);
    insert("2025-04-10T12:00:00.000Z", AUDIT_LOG_MAX_ROWS + 5);

    const march = runReport(app.db, "audit-log", { start: "2025-03-01", end: "2025-03-31" });
    expect(march.rows).toHaveLength(2);
    expect(march.subtitle).toContain("(2 events recorded)");

    const spring = runReport(app.db, "audit-log", { start: "2025-03-01", end: "2025-04-30" });
    expect(spring.rows).toHaveLength(AUDIT_LOG_MAX_ROWS);
    expect(spring.subtitle).toContain(
      `latest ${AUDIT_LOG_MAX_ROWS.toLocaleString("en-US")} of ${(AUDIT_LOG_MAX_ROWS + 7).toLocaleString("en-US")} events`,
    );
  });
});
