import { api, expect, test, uniq } from "./helpers";

test("an item's rate keeps its decimals in the list, a copy and the edit page", async ({
  page,
}) => {
  const name = uniq("Washer");
  await api(page, "POST", "/api/resources/items", { name, unitCost: "0.0055" });
  await page.goto("/items");
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toContainText("0.0055");
  await row.hover();
  await row.getByTitle("Duplicate").click();
  const copy = page.getByRole("row").filter({ hasText: `${name} (Copy)` });
  await expect(copy).toContainText("0.0055");
  const { data } = await api<{ data: Array<{ sourceId: string; name: string }> }>(
    page,
    "GET",
    "/api/resources/items",
  );
  await page.goto(`/items/${data.find((i) => i.name === `${name} (Copy)`)!.sourceId}/edit`);
  await expect(page.getByLabel("Rate", { exact: false }).first()).toHaveValue("0.0055");
});

test("a copy keeps its income account while the chart of accounts is still loading", async ({
  page,
}) => {
  const account = await api<{ data: { sourceId: string } }>(
    page,
    "POST",
    "/api/resources/journalEntryAccounts",
    { accountName: uniq("Workshops"), accountNumber: "4187", accountType: "income" },
  );
  const accountSourceId = account.data.sourceId;
  const name = uniq("Handbook");
  await api(page, "POST", "/api/resources/items", { name, unitCost: "25.00", accountSourceId });
  await page.route("**/api/resources/journalEntryAccounts*", () => {}); // never answers
  await page.goto("/items");
  const row = page.getByRole("row").filter({ hasText: name });
  await row.hover();
  await row.getByTitle("Duplicate").click();
  await expect(page.getByRole("row").filter({ hasText: `${name} (Copy)` })).toBeVisible();
  const { data } = await api<{ data: Array<{ name: string; accountSourceId: string | null }> }>(
    page,
    "GET",
    "/api/resources/items",
  );
  expect(data.find((i) => i.name === `${name} (Copy)`)!.accountSourceId).toBe(accountSourceId);
});
