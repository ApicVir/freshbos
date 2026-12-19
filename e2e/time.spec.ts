import { api, create, createClient, expect, test, uniq } from "./helpers";

test("time entry, Generate Invoice review, then the invoice", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });

  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).click();
  // The client picker searches clients on the server as you type (#492).
  await page.getByRole("combobox", { name: "Client", exact: true }).click();
  await page.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await page.getByRole("option").filter({ hasText: client.organization }).first().click();
  await page.getByLabel("Project", { exact: true }).selectOption({ label: project.title });
  const note = uniq("Homepage wireframes");
  await page.getByLabel("Note", { exact: true }).fill(note);
  await page.getByLabel("Time (H:MM)").fill("2:30");
  await page.getByRole("checkbox", { name: "Billable" }).check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const entry = page.getByRole("row").filter({ hasText: note });
  await expect(entry).toContainText(/2:30\s*Unbilled/);

  await page.getByRole("button", { name: "Generate Invoice" }).first().click();
  const chooser = page.getByRole("dialog", { name: "Generate Invoice: Choose a Client" });
  await expect(chooser.getByRole("radiogroup", { name: "Client" })).toBeVisible();
  // The search box shows once there are many clients (a full run makes plenty).
  const search = chooser.getByRole("searchbox", { name: "Search clients" });
  if (await search.isVisible()) await search.fill(client.organization);
  await chooser.getByRole("radio", { name: `${client.organization} 2h 30m · $225.00` }).check();
  await chooser.getByRole("button", { name: "Continue" }).click();
  const review = page.getByRole("dialog", {
    name: `Review Unbilled Time for ${client.organization}`,
  });
  await expect(
    review.getByRole("checkbox", { name: `${project.title} 2h 30m · $225.00` }),
  ).toBeChecked();
  await expect(review).toContainText(`${note} (2.5 h × $90.00, project rate)`);
  await expect(review).toContainText(/Invoice Total:\s*\$225\.00/);
  await review.getByRole("button", { name: "Create Draft Invoice" }).click();

  await expect(page).toHaveURL(/\/invoices\/\d+/);
  await expect(page.getByRole("main")).toContainText(client.organization);
  await expect(page.getByRole("main")).toContainText("$225.00");
  const id = /\/invoices\/(\d+)/.exec(page.url())![1];
  const { data: invoice } = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(invoice).toMatchObject({
    clientSourceId: client.sourceId,
    amount: "225.00",
    status: "draft",
  });

  // The time is billed now, so it isn't offered again.
  await page.goto("/time-tracking");
  const billed = page.getByRole("row").filter({ hasText: note });
  await expect(billed).toContainText(/Billed/);
  await expect(billed).not.toContainText(/Unbilled/);
});
