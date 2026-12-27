/**
 * Expenses, time, recurring templates and retainers must be for one of the business's clients, as
 * invoices, estimates and credits are (#1397): a made-up `clientSourceId` was saved as given, so the
 * record was on no real client. A record already on a client keeps it.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { recurringExpenses } from "../../db/schema";
import { runRecurringExpense } from "../recurring/recurring-expenses";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = async (organization: string) =>
    (await app.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  return { app, acme: await client("Acme Inc."), globex: await client("Globex Corp.") };
}

const LINES = [{ name: "Work", qty: 1, unitCost: 100 }];
const EXPENSE = { vendor: "North Supply", amount: "50", date: "2026-01-10" };
const RECORDS = [
  ["resources/recurringProfiles", "recurring template", { frequency: "m", linesJson: LINES }],
  ["resources/retainers", "retainer", { title: "Care", startDate: "2026-01-01", amount: "200" }],
  ["resources/expenses", "expense", EXPENSE],
  ["expenses", "expense", EXPENSE],
  ["resources/timeEntries", "time entry", { duration: 3600, startedAt: "2026-01-10T15:00:00Z" }],
] as const;

describe("a record's client must exist", () => {
  for (const [path, noun, body] of RECORDS) {
    it(`/api/${path} refuses a client that doesn't exist, new and on edit`, async () => {
      const { app, acme, globex } = await setup();
      const list = path === "expenses" ? "resources/expenses" : path;
      const made = await app.request("POST", `/api/${path}`, { ...body, clientSourceId: "999999" });
      expect(made.status, JSON.stringify(made.json)).toBe(400);
      expect(made.json.error).toBe(`Choose one of your clients for this ${noun}`);
      expect((await app.request("GET", `/api/${list}`)).json.data).toHaveLength(0);

      const ok = await app.request("POST", `/api/${path}`, { ...body, clientSourceId: acme });
      expect(ok.status, JSON.stringify(ok.json)).toBe(201);
      const at = `/api/${path}/${ok.json.data.sourceId}`;
      const wrong = await app.request("PUT", at, { clientSourceId: "999999" });
      expect(wrong.status, JSON.stringify(wrong.json)).toBe(400);
      expect(wrong.json.error).toBe(`Choose one of your clients for this ${noun}`);
      const moved = await app.request("PUT", at, { clientSourceId: globex });
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
      expect(moved.json.data.clientSourceId).toBe(globex);
    });
  }

  it("a synced timer can't start on or move to a missing client", async () => {
    const { app, acme } = await setup();
    const save = (clientSourceId: string) =>
      app.request("PUT", "/api/timer", {
        running: true,
        elapsedSec: 0,
        startedAtMs: Date.now(),
        clientSourceId,
      });
    expect((await save("999999")).status).toBe(400);
    expect((await app.request("GET", "/api/timer")).json.data).toBeNull();
    expect((await save(acme)).status).toBe(200);
    expect((await save("999999")).status).toBe(400);
    expect((await app.request("GET", "/api/timer")).json.data.clientSourceId).toBe(acme);
    app.sqlite.prepare("UPDATE time_entries SET client_source_id = '777'").run();
    expect((await save("777")).status).toBe(200);
    const logged = await app.request("POST", "/api/resources/timeEntries/new/actions/stop_timer", {
      duration: 120,
    });
    expect(logged.json.data.clientSourceId).toBe("777");
    const resumed = await app.request("PUT", "/api/timer", {
      running: true,
      elapsedSec: 120,
      startedAtMs: Date.now(),
      resumeEntryId: logged.json.data.sourceId,
      clientSourceId: "777",
    });
    expect(resumed.status).toBe(200);
  });

  it("a bulk change to a client that doesn't exist changes no expense", async () => {
    const { app, acme } = await setup();
    const sourceIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const made = await app.request("POST", "/api/expenses", { ...EXPENSE, clientSourceId: acme });
      sourceIds.push(made.json.data.sourceId);
    }
    const res = await app.request("POST", "/api/expenses/bulk-update", {
      sourceIds,
      changes: { clientSourceId: "999999" },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(400);
    const saved = (await app.request("GET", "/api/resources/expenses")).json.data;
    expect(saved.map((e: { clientSourceId: string }) => e.clientSourceId)).toEqual([acme, acme]);
  });

  it("a trip or recurring expense can't start on a client that doesn't exist", async () => {
    const { app, acme } = await setup();
    const trip = { date: "2026-01-10", distance: 10, rateId: "US", billable: true };
    const schedule = (clientSourceId: string) => ({
      frequency: "m",
      nextDate: "2099-01-10",
      template: { vendor: "North Supply", amount: "50", clientSourceId },
    });
    const wrong = [
      await app.request("POST", "/api/expenses/mileage", { ...trip, clientSourceId: "999999" }),
      await app.request("POST", "/api/expenses/recurring", schedule("999999")),
    ];
    for (const res of wrong) {
      expect(res.status, JSON.stringify(res.json)).toBe(400);
      expect(res.json.error).toBe("Choose one of your clients for this expense");
    }
    expect((await app.request("GET", "/api/resources/expenses")).json.data).toHaveLength(0);
    const right = await app.request("POST", "/api/expenses/recurring", schedule(acme));
    expect(right.status, JSON.stringify(right.json)).toBe(201);
    const edit = await app.request("PUT", `/api/expenses/recurring/${right.json.data.sourceId}`, {
      template: schedule("999999").template,
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(400);
  });

  it("a recurring expense whose client went missing before keeps running", async () => {
    const { app, acme } = await setup();
    const made = await app.request("POST", "/api/expenses/recurring", {
      frequency: "m",
      nextDate: "2099-01-10",
      template: { vendor: "North Supply", amount: "50", clientSourceId: acme },
    });
    app.sqlite
      .prepare(
        "UPDATE recurring_expenses SET next_date = '2026-01-10', template_json = json_set(template_json, '$.clientSourceId', '777') WHERE source_id = ?",
      )
      .run(made.json.data.sourceId);
    const row = app.db.select().from(recurringExpenses).get()!;
    const runs = runRecurringExpense({ db: app.db, sqlite: app.sqlite }, row, {
      today: "2026-01-12",
    });
    expect(runs).toMatchObject([{ date: "2026-01-10", expenseSourceId: expect.any(String) }]);
  });

  it("an expense needs no client, and one whose client is already missing stays editable", async () => {
    const { app } = await setup();
    const made = await app.request("POST", "/api/expenses", EXPENSE);
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    // FreshBooks' way to say "no client".
    const zero = await app.request("POST", "/api/expenses", { ...EXPENSE, clientSourceId: "0" });
    expect(zero.status, JSON.stringify(zero.json)).toBe(201);
    const id = made.json.data.sourceId as string;
    app.sqlite.prepare("UPDATE expenses SET client_source_id = '777' WHERE source_id = ?").run(id);
    for (const body of [{ clientSourceId: "777", notes: "Paint" }, { clientSourceId: null }]) {
      const edit = await app.request("PUT", `/api/expenses/${id}`, body);
      expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    }
  });
});
