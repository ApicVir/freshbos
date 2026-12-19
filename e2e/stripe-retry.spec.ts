import type { Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test, today } from "./helpers";
import {
  enableStripe,
  fakeStripeJs,
  invoiceRow,
  MOCK_STRIPE,
  mockControl,
  mockState,
  NO_MOCK_STRIPE,
  onlyPayment,
  payOnline,
} from "./stripe-helpers";

/**
 * AutoPay after a declined card (the client's email, Retry payment) and Charge Card's card field,
 * against the mock Stripe (e2e/stripe-helpers.ts).
 */
test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);

test("AutoPay after a decline: the client is emailed, and Retry payment charges the card once it works", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const template = await create(page, "recurringProfiles", {
    clientSourceId: client.sourceId,
    frequency: "m",
    nextDate: today(30),
    autoBill: true,
    // Emailed: a draft's failed charge emails no one (it would send the client a pay link for it).
    sendEmail: true,
    lines: [{ name: "Monthly retainer", qty: 1, unitCost: 140 }],
  });

  // The client is on AutoPay: paying through Checkout saves the card.
  const first = await createInvoice(page, client.sourceId, 30);
  await payOnline(page, browser, first.sourceId, "$30.00");
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ last4: "4242" });
  const card = (await mockState(page)).paymentIntents.find(
    (pi) => pi.metadata.invoice_source_id === first.sourceId,
  )!.payment_method;

  // The card is declined: the invoice is left to pay, and the client hears about it.
  await mockControl(page, "decline", { payment_method: card });
  const issued = await api(
    page,
    "POST",
    `/api/resources/recurringProfiles/${template.sourceId}/actions/generate_now`,
    {},
  );
  expect(issued.autoBill?.status).toMatch(/failed|retrying/);
  const invoiceId = issued.invoiceSourceId as string;
  expect((await invoiceRow(page, invoiceId)).outstanding).toBe("140.00");
  await expect
    .poll(
      async () => {
        const { data } = await api(
          page,
          "GET",
          `/api/emails?entityType=invoice&entitySourceId=${invoiceId}`,
        );
        return (data as Array<{ subject?: string; body?: string }>).some((m) =>
          /declined/i.test(`${m.subject} ${m.body}`),
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);

  // The client sorts out their card; the owner retries from the invoice.
  await mockControl(page, "decline", { payment_method: card, decline: false });
  await page.goto(`/invoices/${invoiceId}`);
  const banner = page.getByRole("status").filter({ hasText: /declined|retry/i });
  await expect(banner).toBeVisible();
  await page.getByRole("button", { name: "Retry payment" }).click();
  await expect.poll(async () => (await invoiceRow(page, invoiceId)).paymentStatus).toBe("paid");
  expect((await onlyPayment(page, invoiceId)).amount).toBe("140.00");
  const charges = (await mockState(page)).paymentIntents.filter(
    (pi) => pi.metadata.invoice_source_id === invoiceId && pi.status === "succeeded",
  );
  expect(charges).toHaveLength(1);
});

async function openChargeCard(page: Page, invoiceSourceId: string) {
  await page.goto(`/invoices/${invoiceSourceId}`);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("button", { name: "Charge Card" }).click();
  return page.getByRole("dialog", { name: "Charge Card" });
}

test("Charge Card with a card typed into Stripe's field, saved to the client for AutoPay", async ({
  page,
}) => {
  await enableStripe(page);
  await fakeStripeJs(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 55);

  const dialog = await openChargeCard(page, invoice.sourceId);
  await expect(dialog).toContainText("Test card field (mock Stripe)");
  await dialog.getByRole("checkbox", { name: /Save this card to the client for AutoPay/ }).check();
  await dialog.getByRole("button", { name: "Charge $55.00" }).click();
  await expect(dialog).toBeHidden();

  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("55.00");
  // The card is now the client's card on file.
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ kind: "card", last4: "4242" });

  // The next Charge Card offers it.
  const next = await createInvoice(page, client.sourceId, 20);
  const again = await openChargeCard(page, next.sourceId);
  await expect(again).toContainText(/on file/);
  await again.getByRole("button", { name: "Charge $20.00" }).click();
  await expect.poll(async () => (await invoiceRow(page, next.sourceId)).paymentStatus).toBe("paid");
});
