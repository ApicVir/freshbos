/**
 * #517: a line typed on an invoice or estimate is added to Items for future use, as in FreshBooks.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { items } from "../../db/schema";
import { opCaller } from "./domain-test-helpers";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const call = opCaller(t, {});
  const client = await call("POST", "/api/resources/clients", "resources.create", {
    resource: "clients",
    body: { organization: "Acme Inc.", email: "jane@example.com" },
  });
  const clientSourceId = client.json.data.sourceId as string;
  const tax = await call("POST", "/api/resources/taxes", "resources.create", {
    resource: "taxes",
    body: { name: "GST", amount: "5" },
  });
  const existing = await call("POST", "/api/resources/items", "resources.create", {
    resource: "items",
    body: { name: "Logo Design", unitCost: 500 },
  });
  expect(existing.status).toBe(201);
  const db = t.db;
  const itemRows = () => db.select().from(items).all();
  return { call, clientSourceId, taxId: tax.json.data.sourceId as string, itemRows };
}

describe("typed lines become items (#517)", () => {
  it("adds a new line's name, description, rate and tax to Items on invoice save", async () => {
    const { call, clientSourceId, taxId, itemRows } = await setup();
    const res = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        clientSourceId,
        lines: [
          {
            name: "Website Hosting",
            description: "Monthly plan",
            qty: 2,
            unitCost: 25.5,
            taxName1: "GST",
            taxAmount1: "5",
          },
          // Matches the existing item (case and spacing ignored): no duplicate.
          { name: "  logo   design ", qty: 1, unitCost: 450 },
          // Generated lines are left out.
          { name: "Late fee", qty: 1, unitCost: 10, lateFee: true },
          // The editor's untouched blank line.
          { name: "Item", qty: 1, unitCost: 0 },
        ],
      },
    });
    expect(res.json.error).toBeUndefined();
    const rows = itemRows();
    expect(rows.map((r) => r.name ?? "").sort((a, b) => a.localeCompare(b))).toEqual([
      "Logo Design",
      "Website Hosting",
    ]);
    const added = rows.find((r) => r.name === "Website Hosting")!;
    expect(added.description).toBe("Monthly plan");
    expect(added.unitCostAmount).toBe("25.50");
    expect(added.tax1SourceId).toBe(taxId);
    expect(added.inventory).toBeNull();
  });

  it("adds new lines on estimate create and update, once", async () => {
    const { call, clientSourceId, itemRows } = await setup();
    const res = await call("POST", "/api/resources/estimates", "resources.create", {
      resource: "estimates",
      body: { clientSourceId, lines: [{ name: "Copywriting", qty: 1, unitCost: 120 }] },
    });
    expect(res.status).toBe(201);
    const sourceId = res.json.data.sourceId as string;
    expect(itemRows().map((r) => r.name)).toContain("Copywriting");
    const put = await call("PUT", `/api/resources/estimates/${sourceId}`, "resources.update", {
      resource: "estimates",
      sourceId,
      body: {
        lines: [
          { name: "Copywriting", qty: 1, unitCost: 120 },
          { name: "Photography", qty: 3, unitCost: 75 },
        ],
      },
    });
    expect(put.status).toBe(200);
    const names = itemRows().map((r) => r.name);
    expect(names.filter((n) => n === "Copywriting")).toHaveLength(1);
    expect(names).toContain("Photography");
  });

  it("leaves Items alone when a save doesn't send lines", async () => {
    const { call, clientSourceId, itemRows } = await setup();
    const res = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: { clientSourceId, lines: [{ name: "Consulting", qty: 1, unitCost: 100 }] },
    });
    const sourceId = res.json.data.sourceId as string;
    // The item is deleted; a save that only changes notes doesn't bring it back.
    const consulting = itemRows().find((r) => r.name === "Consulting")!;
    await call("DELETE", `/api/resources/items/${consulting.sourceId}`, "resources.delete", {
      resource: "items",
      sourceId: consulting.sourceId,
    });
    const before = itemRows().length;
    await call("PUT", `/api/resources/invoices/${sourceId}`, "resources.update", {
      resource: "invoices",
      sourceId,
      body: { notes: "Thanks" },
    });
    expect(itemRows().length).toBe(before);
  });
});
