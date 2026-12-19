import type { Browser, Page } from "@playwright/test";
import { api, createClient, createInvoice, expect, test } from "./helpers";

/**
 * Online payments through Stripe, against the fake Stripe in scripts/mock-stripe.mjs (the built
 * Worker talks to it through STRIPE_API_BASE_URL; playwright.config.ts starts it). Its hosted
 * Checkout page pays the session and sends the signed `checkout.session.completed` webhook, the only
 * way Freshbos records an online payment.
 */
const MOCK_STRIPE = process.env.E2E_MOCK_STRIPE_URL;
test.skip(!MOCK_STRIPE, "needs the mock Stripe (set E2E_MOCK_STRIPE_URL with E2E_BASE_URL)");

type MockState = {
  paymentIntents: Array<{ id: string; amount: number; metadata: Record<string, string> }>;
  refunds: Array<{ id: string; amount: number; payment_intent: string; status: string }>;
};

async function mockState(page: Page): Promise<MockState> {
  return (await page.request.get(`${MOCK_STRIPE}/__mock/state`)).json();
}

async function invoiceRow(page: Page, id: string) {
  return (await api(page, "GET", `/api/resources/invoices/${id}`)).data;
}

/** The invoice's one payment, as the API returns it. */
async function onlyPayment(page: Page, invoiceSourceId: string) {
  const { data } = await api(page, "GET", "/api/resources/payments");
  const rows = (data as Array<Record<string, any>>).filter(
    (p) => p.invoiceSourceId === invoiceSourceId,
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/**
 * Stripe switched on (Settings → Payments). Its keys are built into the test server, so the toggle
 * is all that's left; other specs don't take online payments, so leaving it on changes nothing.
 */
async function enableStripe(page: Page) {
  await api(page, "PUT", "/api/settings/payments", { stripe: true });
}

/** The client, signed out, pays the whole invoice on its share link through Stripe Checkout. */
async function payOnline(page: Page, browser: Browser, invoiceSourceId: string, total: string) {
  const { url } = await api(page, "GET", `/api/invoices/${invoiceSourceId}/share-link`);
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const clientPage = await context.newPage();
  await clientPage.goto(url);
  await clientPage.getByRole("button", { name: `Pay ${total}` }).click();

  // Stripe's hosted Checkout (the mock's page), then back to the invoice.
  await expect(clientPage.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
  await expect(clientPage.getByRole("main")).toContainText(total.replaceAll("$", "USD "));
  await clientPage.getByRole("button", { name: "Pay", exact: true }).click();
  await expect(clientPage).toHaveURL(/\/view\/invoice\/.+checkout=success/);
  await expect(clientPage.getByRole("main")).toContainText(/payment received|paid/i);
  await context.close();
}

test("a client pays an invoice through Stripe Checkout, and the owner refunds it through Stripe", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 250);

  await payOnline(page, browser, invoice.sourceId, "$250.00");

  // The signed webhook recorded the payment: the invoice is paid, by Stripe.
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("0.00");
  const payment = await onlyPayment(page, invoice.sourceId);
  expect(payment.amount).toBe("250.00");
  expect(String(payment.gateway)).toMatch(/stripe/i);
  const intent = (await mockState(page)).paymentIntents.find(
    (pi) => pi.metadata.invoice_source_id === invoice.sourceId,
  );
  expect(intent?.amount).toBe(25000);

  // Partial refund from the invoice: Refund through Stripe → Other Amount.
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Refund Payment" });
  await expect(dialog).toContainText("Charged $250.00");
  await dialog.getByText("Other Amount").click();
  await dialog.getByLabel("Amount (USD)").fill("100");
  await dialog.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(dialog).toBeHidden();

  // The payment drops by what was refunded, so the invoice is partly paid again (FreshBooks).
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("100.00");
  expect((await invoiceRow(page, invoice.sourceId)).paymentStatus).toBe("partial");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("150.00");
  // Stripe has the one refund; its webhooks (refund.created, charge.refunded) don't count it twice.
  await page.waitForTimeout(1500);
  expect((await mockState(page)).refunds.filter((r) => r.payment_intent === intent!.id)).toEqual([
    expect.objectContaining({ amount: 10000, status: "succeeded" }),
  ]);
  expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("100.00");

  // The client is emailed about the refund (Settings → Notifications → "A refund is made").
  await expect
    .poll(
      async () => {
        const { data } = await api(
          page,
          "GET",
          `/api/emails?entityType=invoice&entitySourceId=${invoice.sourceId}`,
        );
        return (data as Array<{ subject?: string; body?: string; to?: string }>).some(
          (m) => /refund/i.test(`${m.subject} ${m.body}`) && String(m.body).includes("$100.00"),
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);

  // The rest from the Payments list: More Actions → Refund → Full Refund.
  await page.goto("/payments");
  const main = page.getByRole("main");
  await main.getByPlaceholder("Search", { exact: true }).fill(client.organization);
  const row = main.getByRole("row").filter({ hasText: client.organization });
  await expect(row).toHaveCount(1);
  await row.hover();
  await row.getByTitle("More Actions").click();
  await row.getByRole("button", { name: "Refund", exact: true }).click();
  const full = page.getByRole("dialog", { name: "Refund Payment" });
  await expect(full).toContainText("refunded $100.00");
  await expect(full.getByText("Full Refund ($150.00)")).toBeVisible();
  await full.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(full).toBeHidden();

  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("250.00");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("0.00");
  const refunds = (await mockState(page)).refunds.filter((r) => r.payment_intent === intent!.id);
  expect(refunds.map((r) => r.amount).sort((a, b) => a - b)).toEqual([10000, 15000]);
});

test("a payment taken through Stripe can't be edited or deleted, only refunded", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 80);
  await payOnline(page, browser, invoice.sourceId, "$80.00");
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  const payment = await onlyPayment(page, invoice.sourceId);

  // The server refuses: the amount is what Stripe took, and the money only goes back by a refund.
  await api(
    page,
    "PUT",
    `/api/resources/payments/${payment.sourceId}`,
    { amount: "50.00" },
    { expectStatus: 409 },
  );
  await api(page, "DELETE", `/api/resources/payments/${payment.sourceId}`, undefined, {
    expectStatus: 409,
  });
  // Its notes can still change.
  await api(page, "PUT", `/api/resources/payments/${payment.sourceId}`, {
    note: "Paid online",
  });
  const after = await onlyPayment(page, invoice.sourceId);
  expect(after.amount).toBe("80.00");

  // The invoice offers Refund and notes, never Remove Payment.
  await page.goto(`/invoices/${invoice.sourceId}`);
  await expect(page.getByRole("button", { name: "Refund", exact: true })).toBeVisible();
  await expect(page.getByTitle("Edit notes")).toBeVisible();
  await expect(page.getByTitle("Remove Payment")).toHaveCount(0);
});
