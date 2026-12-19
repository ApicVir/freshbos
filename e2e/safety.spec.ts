import { api, createClient, createInvoice, expect, test, uniq } from "./helpers";

test("two tabs editing the same client: the second save is refused (409)", async ({
  page,
  context,
}) => {
  const client = await createClient(page);
  const second = await context.newPage();
  await page.goto(`/clients/${client.sourceId}/edit`);
  await second.goto(`/clients/${client.sourceId}/edit`);
  await expect(page.getByLabel("Company / Organization Name")).toHaveValue(client.organization);
  await expect(second.getByLabel("Company / Organization Name")).toHaveValue(client.organization);

  const renamed = uniq("Renamed Co");
  await page.getByLabel("Company / Organization Name").fill(renamed);
  await page.getByRole("button", { name: "Save Client" }).click();
  await expect(page).toHaveURL(new RegExp(`/clients/${client.sourceId}$`));

  await second.getByLabel("City").fill("Shelbyville");
  const conflict = second.waitForResponse(
    (r) =>
      r.url().includes(`/api/resources/clients/${client.sourceId}`) &&
      r.request().method() === "PUT",
  );
  await second.getByRole("button", { name: "Save Client" }).click();
  expect((await conflict).status()).toBe(409);
  await expect(second.getByText(/This client was changed somewhere else/).first()).toBeVisible();

  const { data } = await api(page, "GET", `/api/resources/clients/${client.sourceId}`);
  expect(data.organization).toBe(renamed);
  expect(data.city ?? "").not.toBe("Shelbyville");
});

test("money fields refuse e-notation", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100);
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const amount = page
    .getByRole("dialog", { name: "Add a Payment" })
    .getByLabel("Payment Amount (USD)");
  await amount.fill("");
  // The "e" is refused, and so is every key after it: never "15" for "1e5" (R5 payments bug 1).
  await amount.pressSequentially("1e5");
  await expect(amount).toHaveValue("1");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  // Deleting takes keys again.
  await amount.press("Backspace");
  await amount.pressSequentially("15");
  await expect(amount).toHaveValue("15");
  await expect(amount).not.toHaveAttribute("aria-invalid", "true");
  await amount.fill("2e3");
  await expect(amount).not.toHaveValue("2e3");

  // The API refuses it too.
  await api(
    page,
    "POST",
    "/api/resources/payments",
    { invoiceSourceId: invoice.sourceId, amount: "1e5", type: "Cash" },
    { expectStatus: 400 },
  );
});
