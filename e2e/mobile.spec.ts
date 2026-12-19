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

test.describe("at 320px wide (#523)", () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

  test("pages don't scroll sideways and forms stack", async ({ page }) => {
    const client = await createClient(page);
    await createInvoice(page, client.sourceId, 1234.5);

    for (const path of ["/", "/invoices", "/clients/new", "/agreements/new"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
      await expectNoSideScroll(page);
    }

    // New Agreement's main column (title, agreement text) is not squeezed to nothing.
    const title = page.getByRole("textbox", { name: /^Title/ }).first();
    expect((await title.boundingBox())?.width ?? 0).toBeGreaterThan(200);

    // The invoice list shows each row's amount and status without scrolling the table.
    await page.goto("/invoices");
    const summary = page.locator(".list-narrow-summary").first();
    await expect(summary).toBeVisible();
    const box = await summary.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
    // The row's action pill sits under it, on screen, not in the off-screen last cell (#542).
    const row = page.locator("tbody tr").filter({ has: summary }).first();
    const pill = row.locator(".ui-row-hover-pill-first");
    await expect(pill).toBeVisible();
    await expect(row.locator(".ui-row-hover-pill-last")).toBeHidden();
    const p = await pill.boundingBox();
    expect((p?.x ?? 0) + (p?.width ?? 0)).toBeLessThanOrEqual(320);
    expect(p?.y ?? 0).toBeGreaterThan(box?.y ?? 0);

    // The notifications menu stays on screen.
    await page.getByRole("button", { name: /Notifications/ }).click();
    const menu = page.locator(".notif-menu");
    await expect(menu).toBeVisible();
    const m = await menu.boundingBox();
    expect(m?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((m?.x ?? 0) + (m?.width ?? 0)).toBeLessThanOrEqual(320);
  });
});
