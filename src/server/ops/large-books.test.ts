/**
 * Large books (a busy business after several years, or a big FreshBooks import): a page of the big
 * lists is read in SQL with the same rows and order as the whole list, a whole list longer than one
 * Durable Object call may return is streamed a page at a time (src/server/rpc.ts callDbList), and
 * assistants get a page, not every row. `pnpm run bench:scale` times the same paths at full size
 * (CONTRIBUTING.md, "Performance at scale").
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { LIST_PAGE_ROWS } from "../list-paging";
import { listResources } from "../repositories/resources";
import type { ListResourcesOptions } from "../repositories/resources";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

const day = (i: number) =>
  new Date(Date.UTC(2024, 0, 1) + (i % 700) * 86_400_000).toISOString().slice(0, 10);

/** Invoices (some archived or deleted, two clients, two currencies) with lines, payments and time. */
function fill(app: ReturnType<typeof createTestApp>, n: number) {
  const insert = app.sqlite.transaction(() => {
    for (let i = 1; i <= n; i += 1) {
      const vis = i % 17 === 0 ? 2 : i % 23 === 0 ? 1 : 0;
      app.db
        .insert(schema.invoices)
        .values({
          sourceId: `inv-${i}`,
          clientSourceId: i % 3 ? "c-1" : "c-2",
          invoiceNumber: `N-${i}`,
          status: i % 5 ? "sent" : "draft",
          amount: "100.00",
          paidAmount: "0.00",
          outstanding: "100.00",
          currencyCode: i % 7 ? "USD" : "CAD",
          // Some share a date, so the order falls back to the id.
          createDate: day(Math.floor(i / 2)),
          visibilityState: vis,
          rawJson: {},
        })
        .run();
      app.db
        .insert(schema.invoiceLines)
        .values({
          invoiceSourceId: `inv-${i}`,
          sourceId: `line-${i}`,
          position: 1,
          name: "Consulting",
          quantity: "1",
          unitCostAmount: "100.00",
          amount: "100.00",
          rawJson: {},
        })
        .run();
      app.db
        .insert(schema.payments)
        .values({
          sourceId: `pay-${i}`,
          invoiceSourceId: `inv-${i}`,
          clientSourceId: i % 3 ? "c-1" : "c-2",
          amount: "10.00",
          currencyCode: i % 7 ? "USD" : "CAD",
          date: day(i),
          visibilityState: i % 19 === 0 ? 1 : 0,
          rawJson: {},
        })
        .run();
      app.db
        .insert(schema.timeEntries)
        .values({
          sourceId: `time-${i}`,
          clientSourceId: i % 3 ? "c-1" : "c-2",
          projectSourceId: i % 2 ? "p-1" : null,
          startedAt: `${day(i)}T09:00:00`,
          duration: 3600,
          billable: true,
          billed: false,
          isLogged: true,
          rawJson: {},
        })
        .run();
    }
  });
  insert();
}

describe("large books", () => {
  it("pages invoices, payments and time entries in SQL exactly like the whole list", async () => {
    const app = await owner();
    fill(app, 300);
    const filters: Array<[string, ListResourcesOptions]> = [
      ["", {}],
      ["clientSourceId=c-2", { clientSourceId: "c-2" }],
      ["currency=cad", { currencyCode: "cad" }],
      ["from=2024-03-01&to=2024-09-30", { from: "2024-03-01", to: "2024-09-30" }],
      ["visibilityState=archived", { visibilityState: "archived" }],
      ["visibilityState=all", { visibilityState: "all" }],
      ["includeArchived=true", { includeArchived: true }],
      ["invoiceSourceId=inv-9", { invoiceSourceId: "inv-9" }],
      ["projectSourceId=p-1", { projectSourceId: "p-1" }],
    ];
    for (const resource of ["invoices", "payments", "timeEntries"] as const) {
      for (const [query, opts] of filters) {
        // Every row, the way the list was always read (no page: nothing read in SQL).
        const rows = JSON.parse(JSON.stringify(listResources(app.db, resource, undefined, opts)));
        expect(rows.length, `${resource}?${query}`).toBeLessThan(300 + 1);
        for (const [offset, limit] of [
          [0, 25],
          [40, 7],
          [Math.max(0, rows.length - 3), 10],
          [rows.length + 5, 10],
        ]) {
          const page = await app.request(
            "GET",
            `/api/resources/${resource}?${query}&limit=${limit}&offset=${offset}`,
          );
          expect(page.status).toBe(200);
          expect(page.json.data, `${resource}?${query} offset ${offset}`).toEqual(
            rows.slice(offset, offset + limit),
          );
        }
      }
    }
  });

  it("streams a list longer than one Durable Object call, every row once, in order", async () => {
    const app = await owner();
    const n = LIST_PAGE_ROWS * 2 + 30;
    fill(app, n);
    const res = await app.request("GET", "/api/resources/payments?visibilityState=all");
    expect(res.status).toBe(200);
    const rows = res.json.data as Array<{ sourceId: string; date: string }>;
    expect(rows).toHaveLength(n);
    expect(new Set(rows.map((r) => r.sourceId)).size).toBe(n);
    const page = await app.request(
      "GET",
      `/api/resources/payments?visibilityState=all&limit=50&offset=${LIST_PAGE_ROWS - 10}`,
    );
    expect(page.json.data).toEqual(rows.slice(LIST_PAGE_ROWS - 10, LIST_PAGE_ROWS + 40));

    // A list that isn't read in SQL (a search) streams too.
    const found = await app.request("GET", "/api/resources/invoices?q=N-&visibilityState=all");
    expect(found.json.data).toHaveLength(n);

    // Expenses have their own list.
    const expenses = app.sqlite.transaction(() => {
      for (let i = 1; i <= LIST_PAGE_ROWS + 5; i += 1)
        app.db
          .insert(schema.expenses)
          .values({
            sourceId: `exp-${i}`,
            vendor: "Paper & Co.",
            amount: "5.00",
            currencyCode: "USD",
            date: day(i),
            rawJson: {},
          })
          .run();
    });
    expenses();
    const allExpenses = await app.request("GET", "/api/expenses");
    expect(allExpenses.json.data).toHaveLength(LIST_PAGE_ROWS + 5);
    const expensePage = await app.request("GET", "/api/expenses?limit=10&offset=995");
    expect(expensePage.json.data).toEqual(allExpenses.json.data.slice(995, 1005));
  });
});

describe("invoice search", () => {
  it("finds the same invoices as reading every one", async () => {
    const app = await owner();
    fill(app, 120);
    app.sqlite
      .prepare(
        "UPDATE invoices SET organization = 'Globex Café', notes = 'Rush job' WHERE source_id = 'inv-7'",
      )
      .run();
    for (const q of [
      "N-1",
      "n-11",
      "globex",
      "café",
      "RUSH",
      "draft",
      "sent",
      "100",
      "usd",
      "cad",
      "inv-9",
      "zzz",
    ]) {
      const listed = await app.request(
        "GET",
        `/api/resources/invoices?q=${encodeURIComponent(q)}&visibilityState=all`,
      );
      const expected = (
        listResources(app.db, "invoices", undefined, { visibilityState: "all" }) as Array<
          Record<string, unknown>
        >
      ).filter((row) =>
        [
          "sourceId",
          "organization",
          "invoiceNumber",
          "notes",
          "status",
          "displayStatus",
          "v3Status",
          "paymentStatus",
          "amount",
          "currencyCode",
        ].some((k) => row[k] != null && String(row[k]).toLowerCase().includes(q.toLowerCase())),
      );
      expect(
        (listed.json.data as Array<{ sourceId: string }>).map((r) => r.sourceId),
        q,
      ).toEqual(expected.map((r) => r.sourceId));
    }
  });
});
