// Regression tests for #232. The first five are the issue's reproduction, contributed by the issue
// reporter (GitHub: ApicVir): deleting or reducing a credit note that was already applied or
// refunded left Client Credits negative and gave the credited income back. The rest cover a
// visibility edit, partial applications plus refunds, equal-to-used and one cent less, released
// credit, and a taxable note.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { resetRateLimit } from "./services/auth-store";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
const day = "2026-11-20",
  end = "2026-11-30";
beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp(
    {},
    {
      fetch: async () => {
        throw Error("Offline");
      },
    },
  );
  await api("POST", "setup", {
    business: {
      name: "Example Trading",
      country: "CA",
      currency: "CAD",
      province: "British Columbia",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());
async function api(method: string, path: string, body?: unknown) {
  const res = await app.request(method, "/api/" + path, body);
  if (res.status < 200 || res.status >= 300)
    throw Error(path + " " + res.status + " " + res.json.error);
  return res.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const report = (id: string, method = "accrual") =>
  runReport(app.db, id, { currency: "CAD", start: "2026-11-01", end, asOf: end, method });
function cents(n: unknown) {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing report value");
  return Math.round(100 * Number(n)) || 0;
}
const card = (r: ReturnType<typeof report>, label: string) =>
  cents(r.summaryCards?.find((c) => c.label === label)?.value);
function balance(label: string) {
  return report("trial-balance")
    .rows.filter((r) => r.label.startsWith(label + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}
function check(actual: unknown, expected: unknown) {
  expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
}
const client = async (organization: string) =>
  (await add("clients", { organization, currencyCode: "CAD" })).sourceId;
const sale = (clientSourceId: string, unitCost = 100) =>
  add("invoices", {
    clientSourceId,
    currencyCode: "CAD",
    createDate: day,
    dueDate: end,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost }],
  });
const credit = (clientSourceId: string, line: Record<string, unknown> = {}) =>
  add("creditNotes", {
    clientSourceId,
    currencyCode: "CAD",
    date: day,
    description: "Adjustment",
    lines: [{ name: "Work", qty: 1, unitCost: 100, ...line }],
  });
const apply = async (owner: string, creditId: string, amount: number, unitCost = 100) => {
  const inv = await sale(owner, unitCost);
  return add("payments", {
    invoiceSourceId: inv.sourceId,
    clientSourceId: owner,
    creditNoteSourceId: creditId,
    fromCredit: true,
    date: day,
    type: "Credit",
    amount,
  });
};
const refund = (creditId: string, amount: number) =>
  api("POST", "resources/creditNotes/" + creditId + "/actions/refund_credit", {
    date: day,
    amount,
  });
const snapshot = () => {
  const tb = report("trial-balance");
  return {
    ar: balance("Accounts Receivable"),
    credit: -balance("Client Credits") || 0,
    income: card(report("profit-loss"), "Total Income"),
    cash: balance("Cash"),
    tax: balance("Sales Taxes Payable"),
    difference: card(tb, "Total Debits") - card(tb, "Total Credits"),
  };
};
const creditRow = (id: string) =>
  app.sqlite
    .prepare("select amount, visibility_state v from credit_notes where source_id=?")
    .get(id) as { amount: string; v: number | null };

for (const use of ["applied", "refunded"]) {
  for (const edit of ["delete", "reduce"]) {
    it(edit + " " + use + " credit (#232, ApicVir)", async () => {
      const owner = await client("Buyer");
      const cn = await credit(owner);
      const path = "resources/creditNotes/" + cn.sourceId;
      if (use === "applied") await apply(owner, cn.sourceId, 100);
      else await refund(cn.sourceId, 100);
      const before = snapshot();
      expect(before.credit).toBe(0);
      const r =
        edit === "delete"
          ? await app.request("DELETE", "/api/" + path)
          : await app.request("PUT", "/api/" + path, { amount: 99.99 });
      check(
        { rejected: [400, 409, 422].includes(r.status), ...snapshot() },
        {
          rejected: true,
          ...before,
        },
      );
      expect(r.json.error).toMatch(/Reverse the applications first/);
      check(creditRow(cn.sourceId), { amount: "100.00", v: 0 });
    });
  }
}

it("undo the application before removing the credit (#232, ApicVir)", async () => {
  const owner = await client("Buyer"),
    cn = await credit(owner),
    inv = await sale(owner);
  const p = await add("payments", {
    invoiceSourceId: inv.sourceId,
    clientSourceId: owner,
    creditNoteSourceId: cn.sourceId,
    fromCredit: true,
    date: day,
    type: "Credit",
    amount: 100,
  });
  await api("DELETE", "resources/payments/" + p.sourceId);
  await api("DELETE", "resources/creditNotes/" + cn.sourceId);
  check(
    [balance("Accounts Receivable"), balance("Client Credits"), balance("Cash")],
    [10000, 0, 0],
  );
});

it("deleting through a visibility edit is refused like a delete", async () => {
  const owner = await client("Buyer");
  const cn = await credit(owner);
  await apply(owner, cn.sourceId, 40);
  const before = snapshot();
  const r = await app.request("PUT", "/api/resources/creditNotes/" + cn.sourceId, {
    visibilityState: 1,
  });
  expect(r.status).toBe(409);
  expect(r.json.error).toMatch(/Reverse the applications first/);
  check(snapshot(), before);
  check(creditRow(cn.sourceId), { amount: "100.00", v: 0 });
});

it("partial application plus refund: equal to used is fine, one cent less is refused", async () => {
  const owner = await client("Buyer");
  const cn = await credit(owner);
  await apply(owner, cn.sourceId, 40, 40);
  await refund(cn.sourceId, 30);
  const path = "/api/resources/creditNotes/" + cn.sourceId;
  // Unused part can still go.
  expect((await app.request("PUT", path, { amount: 80 })).status).toBe(200);
  const before = snapshot();
  const short = await app.request("PUT", path, { amount: 69.99 });
  expect(short.status).toBe(409);
  expect(short.json.error).toMatch(/70\.00 CAD/);
  check(snapshot(), before);
  check(creditRow(cn.sourceId).amount, "80.00");
  // Exactly what was used: nothing left, nothing negative.
  const equal = await app.request("PUT", path, { amount: 70 });
  expect(equal.status).toBe(200);
  check(snapshot(), { ...before, credit: 0, income: before.income + 1000 });
  expect(equal.json.data.remainingAmount ?? "0.00").toMatch(/^0(\.00)?$/);
  // Still used, so it can't be deleted.
  expect((await app.request("DELETE", path)).status).toBe(409);
  check(creditRow(cn.sourceId), { amount: "70.00", v: 0 });
});

it("released credit can be reduced and deleted again", async () => {
  const owner = await client("Buyer");
  const cn = await credit(owner);
  const p = await apply(owner, cn.sourceId, 100);
  const path = "/api/resources/creditNotes/" + cn.sourceId;
  expect((await app.request("PUT", path, { amount: 50 })).status).toBe(409);
  await api("DELETE", "resources/payments/" + p.sourceId);
  expect((await app.request("PUT", path, { amount: 50 })).status).toBe(200);
  expect((await app.request("DELETE", path)).status).toBe(200);
  check(
    { ar: balance("Accounts Receivable"), credit: balance("Client Credits") },
    { ar: 10000, credit: 0 },
  );
});

it("a used taxable credit keeps its tax lines when the change is refused", async () => {
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  const owner = await client("Buyer");
  const cn = await credit(owner, { taxName1: "GST", taxPercent1: 5 });
  expect(cn.amount).toMatch(/^105(\.00)?$/);
  await refund(cn.sourceId, 105);
  const before = snapshot();
  const taxBefore = card(report("tax-summary"), "Taxes Billed (Sales)");
  const path = "/api/resources/creditNotes/" + cn.sourceId;
  // 100.00 is the pre-tax amount; the refund used the whole 105.00.
  expect((await app.request("PUT", path, { amount: 100 })).status).toBe(409);
  expect((await app.request("DELETE", path)).status).toBe(409);
  check(snapshot(), before);
  expect(card(report("tax-summary"), "Taxes Billed (Sales)")).toBe(taxBefore);
  check(creditRow(cn.sourceId), { amount: "105.00", v: 0 });
});
