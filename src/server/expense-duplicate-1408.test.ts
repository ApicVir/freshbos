// Regression test for #1408 (reported by tommyent): duplicating an expense through the API dropped
// its tax and markup, while Duplicate on the web page kept both. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}

type Expense = {
  sourceId: string;
  amount: string;
  markupPercent: string | null;
  billable: boolean | null;
  isPersonal: boolean | null;
  taxes: Array<{ slot: number; taxName: string; taxPercent: string; taxAmount: string }>;
};

describe("POST /api/resources/expenses/:id/actions/duplicate (#1408)", () => {
  it("keeps the expense's taxes and markup, like Duplicate on the web page", async () => {
    const client = (await api("POST", "resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })) as { sourceId: string };
    const orig = (await api("POST", "resources/expenses", {
      vendor: "Example Supplies",
      amount: "110.00",
      taxInclusive: true,
      taxName1: "GST",
      taxPercent1: "10",
      taxAmount1: "10.00",
      taxName2: "PST",
      taxPercent2: "5",
      taxAmount2: "5.00",
      currencyCode: "CAD",
      date: "2026-06-01",
      clientSourceId: client.sourceId,
      billable: true,
      markupPercent: 25,
    })) as Expense;

    await api("POST", `resources/expenses/${orig.sourceId}/actions/duplicate`, {});

    const all = (await api("GET", "resources/expenses")) as Array<{ sourceId: string }>;
    const copyId = all.map((e) => e.sourceId).find((id) => id !== orig.sourceId);
    expect(copyId).toBeTruthy();
    const original = (await api("GET", `resources/expenses/${orig.sourceId}`)) as Expense;
    const copy = (await api("GET", `resources/expenses/${copyId}`)) as Expense;

    const taxesOf = (e: Expense) =>
      e.taxes.map(({ slot, taxName, taxPercent, taxAmount }) => ({
        slot,
        taxName,
        taxPercent: Number(taxPercent),
        taxAmount: Number(taxAmount),
      }));
    expect(taxesOf(original)).toEqual([
      { slot: 1, taxName: "GST", taxPercent: 10, taxAmount: 10 },
      { slot: 2, taxName: "PST", taxPercent: 5, taxAmount: 5 },
    ]);
    expect(taxesOf(copy)).toEqual(taxesOf(original));
    expect(Number(copy.amount)).toBe(110);
    expect(Number(copy.markupPercent)).toBe(25);
    expect(Boolean(copy.billable)).toBe(true);
  });
});
