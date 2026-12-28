import { createClient, createInvoice, expect, test } from "./helpers";

// An open row menu hangs over the rows below it. Their action pills, which take clicks even while
// hidden, must stay under it: otherwise picking an item could archive or edit another record.
test("an open row menu covers the action pills of the rows below it", async ({ page }) => {
  const client = await createClient(page);
  for (const amount of [11, 12, 13, 14, 15, 16]) {
    await createInvoice(page, client.sourceId, amount);
  }
  await page.goto(`/invoices?client=${client.sourceId}`);
  const rows = page
    .getByRole("row")
    .filter({ has: page.getByRole("checkbox", { name: /^Select row/ }) });
  await expect(rows).toHaveCount(6);

  await rows.first().hover();
  await rows.first().getByRole("button", { name: "More Actions" }).click();
  const menu = rows.first().getByRole("menu");
  await expect(menu).toBeVisible();

  // Everywhere down the middle of the menu, the menu itself is what the pointer meets.
  const covered = await menu.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const hits: string[] = [];
    for (let y = box.top + 2; y < Math.min(box.bottom, window.innerHeight) - 2; y += 4) {
      const hit = document.elementFromPoint(x, y);
      if (hit && !el.contains(hit)) hits.push(hit.closest("[title]")?.getAttribute("title") ?? "?");
    }
    return hits;
  });
  expect(covered).toEqual([]);

  // So moving down it keeps the pointer in the first row, and no other row shows its pill.
  for (const item of await menu.getByRole("menuitem").all()) {
    await item.hover();
    for (const row of (await rows.all()).slice(1)) {
      await expect(row.locator(".ui-row-hover-pill")).toHaveCSS("opacity", "0");
    }
  }
});
