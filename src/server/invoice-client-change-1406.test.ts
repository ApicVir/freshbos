/**
 * Moving a part-paid invoice to another client (#1406). Payments recorded by hand move with it, so
 * the new client owes what's left and the old client nothing. A payment made from the old client's
 * credit, or charged online through Stripe or PayPal, is money that came from the old client: the
 * move is refused with why.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTypedResource } from "./repositories/resources";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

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
    (
      await app.request("POST", "/api/resources/clients", {
        organization,
        currencyCode: "USD",
      })
    ).json.data.sourceId as string;
  const acme = await client("Acme Inc.");
  const initech = await client("Initech");
  const invoice = async (clientSourceId: string, amount: number) => {
    const res = await app.request("POST", "/api/resources/invoices", {
      clientSourceId,
      status: "sent",
      createDate: "2026-02-01",
      currencyCode: "USD",
      lines: [{ name: "Work", qty: 1, unitCost: amount }],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data.sourceId as string;
  };
  const statement = async (clientSourceId: string) =>
    (await app.request("GET", `/api/clients/${clientSourceId}/statement?format=json`)).json.data
      .closingMinor as number;
  return { app, acme, initech, invoice, statement };
}

describe("changing the client of a part-paid invoice (#1406)", () => {
  it("moves recorded payments with the invoice", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    const pay = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 40,
      date: "2026-02-05",
      type: "Check",
      currencyCode: "USD",
    });
    expect(pay.status).toBe(201);

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);

    // The issue's table: the invoice, Initech's statement and Acme's statement agree.
    const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
    expect(saved.clientSourceId).toBe(initech);
    expect(Number(saved.outstanding)).toBe(60);
    expect(await statement(initech)).toBe(6000);
    expect(await statement(acme)).toBe(0);

    const payment = (await app.request("GET", `/api/resources/payments/${pay.json.data.sourceId}`))
      .json.data;
    expect(payment.clientSourceId).toBe(initech);
  }, 30_000);

  it("refuses the move when the old client's credit paid part of it", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    const credit = await app.request("POST", "/api/resources/creditNotes", {
      clientSourceId: acme,
      currencyCode: "USD",
      createDate: "2026-02-01",
      lines: [{ name: "Goodwill", qty: 1, unitCost: 30 }],
    });
    expect(credit.status, JSON.stringify(credit.json)).toBe(201);
    const applied = await app.request(
      "POST",
      `/api/resources/invoices/${inv}/actions/apply_credit`,
      { creditNoteSourceId: credit.json.data.sourceId, amount: 30, date: "2026-02-05" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toContain("paid in part with its client's credit");
    const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
    expect(saved.clientSourceId).toBe(acme);
    expect(await statement(initech)).toBe(0);
  }, 30_000);

  for (const gateway of ["Stripe", "PayPal"] as const) {
    it(`refuses the move when part of it was paid online through ${gateway}`, async () => {
      const { app, acme, initech, invoice } = await setup();
      const inv = await invoice(acme, 100);
      createTypedResource(app.db, "payments", {
        invoiceSourceId: inv,
        amount: 40,
        date: "2026-02-05",
        type: "Credit Card",
        gateway,
        transactionId: "txn_test_1406",
        currencyCode: "USD",
      });

      const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
        clientSourceId: initech,
      });
      expect(moved.status).toBe(409);
      expect(moved.json.error).toContain(`paid in part online through ${gateway}`);
      const saved = (await app.request("GET", `/api/resources/invoices/${inv}`)).json.data;
      expect(saved.clientSourceId).toBe(acme);
    }, 30_000);
  }

  it("refuses the move when its overpayment already paid another invoice", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const overpaid = await invoice(acme, 100);
    const second = await invoice(acme, 40);
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: overpaid,
      amount: 140,
      date: "2026-02-05",
      type: "Check",
    });
    const applied = await app.request(
      "POST",
      `/api/resources/invoices/${second}/actions/apply_credit`,
      { amount: 40, date: "2026-02-06" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect(await statement(acme)).toBe(0);

    const moved = await app.request("PUT", `/api/resources/invoices/${overpaid}`, {
      clientSourceId: initech,
    });
    expect(await statement(acme)).toBe(0);
    expect(await statement(initech)).toBe(0);
    expect(moved.status).toBe(409);
    expect(moved.json.error).toContain("was overpaid, and that credit was already");
  }, 30_000);

  it("moves an overpayment nobody has used yet along with the invoice", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 140,
      date: "2026-02-05",
      type: "Check",
    });
    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(await statement(acme)).toBe(0);
    expect(await statement(initech)).toBe(-4000);
  }, 30_000);

  it("refuses the move when a payment is in a locked period", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 40,
      date: "2026-01-25",
      type: "Check",
    });
    const locked = await app.request("PUT", "/api/settings/accounting", {
      financialLockDate: "2026-01-31",
    });
    expect(locked.status, JSON.stringify(locked.json)).toBe(200);

    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(409);
    expect(moved.json.error).toMatch(/locked/i);
    expect(await statement(acme)).toBe(6000);
  }, 30_000);

  it("moves an unpaid invoice as before", async () => {
    const { app, acme, initech, invoice, statement } = await setup();
    const inv = await invoice(acme, 100);
    const moved = await app.request("PUT", `/api/resources/invoices/${inv}`, {
      clientSourceId: initech,
    });
    expect(moved.status).toBe(200);
    expect(await statement(initech)).toBe(10000);
    expect(await statement(acme)).toBe(0);
  }, 30_000);
});
