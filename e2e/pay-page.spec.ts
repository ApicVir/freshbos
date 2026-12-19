import { api, createClient, createInvoice, expect, test } from "./helpers";
import { clientBrowser, enableStripe, MOCK_STRIPE, NO_MOCK_STRIPE } from "./stripe-helpers";

/** The client's pay page: amounts it won't charge as typed, and coming back from Checkout (#701). */
test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);

test("a pasted amount with too many decimals stays and turns Pay off; Back from Checkout leaves Pay usable", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 200, { allowPartialPayments: true });
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const buyer = await clientBrowser(browser);
  await buyer.page.goto(url);

  const amount = buyer.page.getByLabel("Amount to pay");
  const pay = buyer.page.locator(".btn.primary").first();
  await expect(pay).toHaveText("Pay $200.00");

  // Pasted 75.555: it stays in the field, refused, and Pay never offers the full $200 instead.
  await amount.fill("75.555");
  await expect(amount).toHaveValue("75.555");
  await expect(pay).toHaveText("Pay");
  await expect(pay).toBeDisabled();

  // Corrected: Pay charges what was typed.
  await amount.fill("75.55");
  await expect(pay).toHaveText("Pay $75.55");
  await expect(pay).toBeEnabled();
  await pay.click();
  await expect(buyer.page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
  await expect(buyer.page.getByRole("main")).toContainText("USD 75.55");

  // Back from Checkout without paying: Pay works again, not stuck on "Opening secure checkout…".
  await buyer.page.goBack();
  const again = buyer.page.locator(".btn.primary").first();
  await expect(again).toBeEnabled();
  await expect(again).not.toHaveText(/Opening secure checkout/);

  // Playwright's browser has no back/forward cache, so the page is reloaded above. A browser that
  // keeps it shows the page as it was left ("Opening secure checkout…"), then fires a persisted
  // pageshow: Checkout is held on this page here, and that pageshow restores Pay.
  await buyer.page.route(/\/api\/public\/invoices\/[^/]+\/checkout$/, (route) =>
    route.fulfill({ json: { url: "#checkout-held" } }),
  );
  await again.click();
  await expect(again).toHaveText("Opening secure checkout…");
  await expect(again).toBeDisabled();
  await buyer.page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect(again).toHaveText("Pay $200.00");
  await expect(again).toBeEnabled();
  await buyer.context.close();
});

test("a balance with a fraction of a yen shows how to pay, not a Pay button that fails", async ({
  page,
  browser,
}) => {
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 799);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const buyer = await clientBrowser(browser);
  // A JPY balance with a fraction can only be left from before #459, so the page is shown one.
  const note =
    "The 798.50 JPY left on this invoice includes a fraction of a unit, which a card can't be charged in JPY, so it can't be paid online. Please contact the business to settle it.";
  await buyer.page.route(/\/api\/public\/invoices\/[^/]+$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.data.invoice.currencyCode = "JPY";
    body.data.invoice.amount = "798.50";
    body.data.invoice.outstanding = "798.50";
    body.data.paymentOptions = {
      ...body.data.paymentOptions,
      allowPartialPayments: true,
      outstanding: "798.50",
      minimum: "1",
      cardChargeNote: note,
    };
    await route.fulfill({ response: res, json: body });
  });
  await buyer.page.goto(url);
  await expect(buyer.page.getByRole("main")).toContainText(note);
  await expect(buyer.page.getByRole("main")).toContainText("How to pay");
  await expect(buyer.page.getByRole("button", { name: /^Pay/ })).toHaveCount(0);
  await expect(buyer.page.getByLabel("Amount to pay")).toHaveCount(0);
  await buyer.context.close();
});
