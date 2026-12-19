import type { Page } from "@playwright/test";
import { api, createClient, createInvoice, expect, test } from "./helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** The page doesn't scroll sideways: nothing is wider than the 390px screen. */
async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => {
    const doc = document.scrollingElement ?? document.documentElement;
    return doc.scrollWidth - doc.clientWidth;
  });
  expect(overflow, `${page.url()} scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(1);
}

test("key pages work at 390px wide", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 321.5);

  const pages: Array<[string, string | RegExp]> = [
    ["/", /Dashboard|Getting started|Welcome/i],
    ["/clients", "Clients"],
    [`/clients/${client.sourceId}`, client.organization],
    ["/invoices", "Invoices"],
    [`/invoices/${invoice.sourceId}`, `Invoice ${invoice.invoiceNumber}`],
    ["/invoices/new", "New Invoice"],
    ["/expenses", "Expenses"],
    ["/expenses/new", "New Expense"],
    ["/time-tracking", "Time Tracking"],
    ["/reports", "Reports"],
    ["/reports/profit-loss", "Profit and Loss"],
    ["/settings", "Settings"],
  ];
  for (const [path, heading] of pages) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first(), path).toContainText(heading);
    await expectNoSideScroll(page);
  }

  // The navigation opens from the menu button.
  await page.goto("/invoices");
  await page.getByRole("button", { name: /menu/i }).first().click();
  await expect(
    page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Clients" }),
  ).toBeVisible();
});

test("the client's invoice page works at 390px wide", async ({ page, browser }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 88);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const clientPage = await context.newPage();
  await clientPage.goto(url);
  await expect(clientPage.getByRole("main")).toContainText("$88.00");
  await expectNoSideScroll(clientPage);
  await clientPage.goto("/portal");
  await expect(
    clientPage.getByRole("heading", { name: "Sign in to your client account" }),
  ).toBeVisible();
  await expectNoSideScroll(clientPage);
  await context.close();
});
