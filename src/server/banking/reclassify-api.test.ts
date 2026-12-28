import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { appEvents, expenses } from "../../db/schema";
import {
  completeReconciliation,
  getReconciliation,
  setCleared,
  startReconciliation,
} from "../services/reconciliation-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

/** The API and MCP side of reclassifying a reconciled bank line (#1523). */
let app: ReturnType<typeof createTestApp>;
let account: string;
let travel: string;
let meals: string;
let reconciliation: string;

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  expect([200, 201], JSON.stringify(r.json)).toContain(r.status);
  return r.json;
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  account = (
    await api("POST", "resources/bankConnections", {
      institutionName: "Example Bank",
      accountName: "Operating",
      currencyCode: "USD",
    })
  ).data.sourceId;
  travel = (await api("POST", "resources/expenseCategories", { category: "Travel Example" })).data
    .sourceId;
  meals = (await api("POST", "resources/expenseCategories", { category: "Meals Example" })).data
    .sourceId;
  await api("POST", "resources/bankTransactions", {
    sourceId: "line",
    bankConnectionSourceId: account,
    date: "2026-03-05",
    amount: 120,
    merchant: "Acme Air",
    currencyCode: "USD",
  });
  await api("POST", "banking/transactions/line/create-expense", { categorySourceId: travel });
  reconciliation = startReconciliation(
    app.db,
    {
      bankConnectionSourceId: account,
      statementStartDate: "2026-03-01",
      statementEndDate: "2026-03-31",
      openingBalance: "500.00",
      endingBalance: "380.00",
    },
    null,
  ).reconciliation.sourceId;
  setCleared(app.db, reconciliation, ["line"], true);
  completeReconciliation(app.db, reconciliation, null);
});
afterEach(() => app.close());

it("reclassifies a reconciled line through the API and records it in the activity log", async () => {
  const res = await api("POST", "banking/transactions/line/reclassify", {
    type: "split",
    parts: [
      { categorySourceId: travel, amount: "100.00" },
      { categorySourceId: meals, amount: "20.00" },
    ],
  });
  expect(res.after.type).toBe("split");
  expect(res.transaction).toMatchObject({ reconciled: true, reclassifiable: true });
  const live = app.db
    .select()
    .from(expenses)
    .all()
    .filter((e) => e.visibilityState !== 1)
    .map((e) => [e.categorySourceId, e.amount]);
  expect(live).toEqual([
    [travel, "100.00"],
    [meals, "20.00"],
  ]);
  expect(getReconciliation(app.db, reconciliation).summary.clearedBalance).toBe("380.00");
  const event = app.db
    .select()
    .from(appEvents)
    .where(eq(appEvents.type, "banking.transaction.reclassify"))
    .get();
  expect(event?.payloadJson).toMatchObject({
    transactionId: "line",
    reconciled: true,
    before: { type: "category", categorySourceId: travel },
    after: { type: "split" },
  });

  // Parts that don't add up are refused.
  const bad = await app.request("POST", "/api/banking/transactions/line/reclassify", {
    type: "split",
    parts: [
      { categorySourceId: travel, amount: "100.00" },
      { categorySourceId: meals, amount: "10.00" },
    ],
  });
  expect(bad.status).toBe(400);
});

it("lets a reconciled line's description change, and nothing that moves money", async () => {
  await api("PUT", "resources/bankTransactions/line", {
    description: "Flight to the trade show",
    merchant: "Acme Air",
    amount: "120.00",
  });
  for (const body of [{ amount: 99 }, { date: "2026-03-06" }, { currencyCode: "EUR" }]) {
    const r = await app.request("PUT", "/api/resources/bankTransactions/line", body);
    expect(r.status, JSON.stringify(body)).toBe(409);
    expect(JSON.stringify(r.json)).toMatch(/completed bank reconciliation/);
  }
  expect((await app.request("DELETE", "/api/resources/bankTransactions/line")).status).toBe(409);
  expect((await app.request("POST", "/api/banking/transactions/line/unmatch")).status).toBe(409);
  const expense = (
    await api("POST", "resources/expenses", {
      amount: 120,
      currencyCode: "USD",
      date: "2026-03-05",
      vendor: "Acme Air",
    })
  ).data.sourceId;
  const match = await app.request("POST", "/api/banking/transactions/line/match", {
    type: "expense",
    sourceId: expense,
  });
  expect(match.status).toBe(409);
  const line = (await api("GET", "resources/bankTransactions/line")).data;
  expect(line).toMatchObject({ description: "Flight to the trade show", date: "2026-03-05" });
});
