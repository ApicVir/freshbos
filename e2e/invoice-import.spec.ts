import type { Locator, Page } from "@playwright/test";
import { api, createClient, expect, test, today, uniq } from "./helpers";

// Invoices → More Actions → Import Invoices, with another app's export (#1251).

const HEAD =
  "*InvoiceNo,*Customer,*InvoiceDate,*DueDate,Item(Product/Service),ItemDescription,ItemQuantity,ItemRate,*ItemAmount,Tax Name,Tax Rate,Invoice Total";

type Answers = { currency?: string; amounts?: string; dates?: string };
/** What a file doesn't say, or can be read two ways, is chosen in the window. */
async function answer(dialog: Locator, { currency, amounts, dates }: Answers) {
  if (currency) await dialog.getByLabel("Currency *").selectOption(currency);
  if (amounts) await dialog.getByLabel("Amounts are written").selectOption(amounts);
  if (dates) await dialog.getByLabel("Dates are written").selectOption(dates);
}
const IN_BOOKS = "Already in BosBooks: the same date and amount";
const PLAIN = { currency: "USD" };

async function openImport(page: Page, csv: string, answers: Answers = PLAIN) {
  await page.goto("/invoices");
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menuitem", { name: "Import Invoices" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "invoices.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await answer(dialog, answers);
  return dialog;
}

/** Another page's import, with a file in it. */
async function openOther(page: Page, path: string, menu: string, title: string, csv: string) {
  await page.goto(path);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menu").getByText(menu, { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.getByLabel("CSV Content").fill(csv);
  return dialog;
}

const byNumber = async (page: Page, numbers: string[]) =>
  (
    await api(
      page,
      "GET",
      `/api/invoices/list?numbers=${encodeURIComponent(JSON.stringify(numbers))}`,
    )
  ).data.rows as Array<{ sourceId: string; invoiceNumber: string }>;

test("an export becomes invoices with their lines, and importing it again adds nothing", async ({
  page,
}) => {
  const known = await createClient(page);
  const newName = uniq("Rocket Supplies");
  const [a, b, c] = ["A", "B", "C"].map((n) => uniq(n).replaceAll(" ", "-"));
  const csv = `${HEAD}
${a},${known.organization},25/09/2025,25/10/2025,Design,Home page,2,150.00,300.00,HST,13,452.00
${a},${known.organization},25/09/2025,25/10/2025,Hosting,,1,100.00,100.00,HST,13,452.00
${b},${newName},03/10/2025,02/11/2025,Support,October,1.5,80.00,120.00,,,120.00
${b},${newName},03/10/2025,02/11/2025,Travel,,1,30.00,30.00,,,
${c},${newName},04/10/2025,03/11/2025,Support,November,1,300.00,300.00,,,270.00
`.replace(",120.00\n", ",150.00\n");

  const dialog = await openImport(page, csv);
  // 25/09 says how 03/10 is meant.
  await expect(dialog.getByLabel("Dates are written")).toHaveValue("dd/mm/yyyy");
  await expect(dialog.getByText("2 ready, 1 to check.")).toBeVisible();
  await expect(dialog.getByText(`1 new client will be added: ${newName}.`)).toBeVisible();
  await expect(
    dialog.getByRole("cell", { name: "The file's total is 270.00, BosBooks works out 300.00" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Import 2 invoices" }).click();

  // The window stays open to say what happened.
  await expect(dialog.getByText("Imported 2 sent invoices and added 1 client.")).toBeVisible();
  await expect(dialog.getByText(`Line 6 (${c}): The file's total is 270.00`)).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  const rows = await byNumber(page, [a, b, c]);
  expect(rows.map((r) => r.invoiceNumber).sort()).toEqual([a, b]);
  const first = (
    await api(
      page,
      "GET",
      `/api/resources/invoices/${rows.find((r) => r.invoiceNumber === a)!.sourceId}`,
    )
  ).data;
  expect(first).toMatchObject({
    clientSourceId: known.sourceId,
    createDate: "2025-09-25",
    dueDate: "2025-10-25",
    amount: "452.00",
  });
  expect(first.lines).toHaveLength(2);

  const again = await openImport(page, csv);
  await expect(again.getByText("0 ready, 2 already in BosBooks, 1 to check.")).toBeVisible();
  await expect(again.getByRole("button", { name: "Import 0 invoices" })).toBeDisabled();
  // The one left out can still be imported on purpose; the others stay as they are.
  await again.getByRole("checkbox").check();
  await again.getByRole("button", { name: "Import 1 invoice" }).click();
  await expect(again.getByText("Skipped 2 invoices already in BosBooks.")).toBeVisible();
  await expect(again.getByText(`Line 2 (${a})`)).toBeVisible();
  await expect(again.getByText(`Line 4 (${b})`)).toBeVisible();
  await expect(
    again.getByText("Check 1 imported invoice that differs from the file:"),
  ).toBeVisible();
  expect(await byNumber(page, [a, b, c])).toHaveLength(3);
});

test("the currency and an amount like 1.250 are asked about, not guessed", async ({ page }) => {
  const number = uniq("EU").replaceAll(" ", "-");
  const csv = `Invoice Number;Invoice Date;Customer;Amount\n${number};2026-06-01;${uniq("Fir Plum")};1.250`;
  const dialog = await openImport(page, csv, {});
  const importButton = dialog.getByRole("button", { name: /^Import \d/ });
  const open = dialog.getByRole("alert");
  await expect(open).toHaveText("Still to choose: the currency, how amounts are written.");
  await expect(importButton).toBeDisabled();
  // None of its columns holds currency codes, so none is offered.
  await expect(
    dialog.getByLabel("Currency *").locator("option", { hasText: "Customer" }),
  ).toHaveCount(0);
  await answer(dialog, { currency: "EUR" });
  await expect(open).toHaveText("Still to choose: how amounts are written.");
  await expect(importButton).toBeDisabled();
  await answer(dialog, { amounts: "123.456,00" });
  await expect(dialog.getByText("1 ready.")).toBeVisible();
  await dialog.getByRole("button", { name: "Import 1 invoice" }).click();
  await expect(dialog.getByText(/^Imported 1 sent invoice/)).toBeVisible();
  const [row] = await byNumber(page, [number]);
  const saved = (await api(page, "GET", `/api/resources/invoices/${row.sourceId}`)).data;
  expect(saved).toMatchObject({ amount: "1250.00", currencyCode: "EUR" });
});

test("a file that can be read only one way isn't asked about, and can still be read another way", async ({
  page,
}) => {
  const number = uniq("US").replaceAll(" ", "-");
  const csv = `Invoice Number,Invoice Date,Customer,Amount,Currency\n${number},06/25/2026,${uniq("Fir Plum")},"1,250.50",USD`;
  const dialog = await openImport(page, csv, {});
  await expect(dialog.getByText("1 ready.")).toBeVisible();
  await expect(dialog.getByRole("cell", { name: "$1,250.50" })).toBeVisible();
  await expect(dialog.getByLabel("Amounts are written")).toHaveValue("123,456.00");
  await expect(dialog.getByLabel("Dates are written")).toHaveValue("mm/dd/yyyy");
  await answer(dialog, { amounts: "123.456,00" });
  await expect(dialog.getByRole("cell", { name: 'Invalid amount "1,250.50"' })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Import 0 invoices" })).toBeDisabled();
  // A date with the year first reads the same in every format.
  await dialog.getByLabel("CSV Content").fill(csv.replace("06/25/2026", "2026-06-25"));
  await expect(dialog.getByText("1 ready.")).toBeVisible();
  await expect(dialog.getByLabel("Dates are written")).toHaveCount(0);
});

test("expenses and other income ask for the same things", async ({ page }) => {
  for (const [path, menu, title, vendor, cell] of [
    ["/expenses", "Import Expenses", "Import Expenses from CSV", "vendor", /€1,250\.00/],
    ["/payments", "Import Other Income (CSV)", "Import Other Income (CSV)", "source", /€1,250\.00/],
  ] as const) {
    const csv = `date,${vendor},amount\n05/01/2026,${uniq("Example Shop")},1.250`;
    const dialog = await openOther(page, path, menu, title, csv);
    const run = dialog.getByRole("button", { name: /^Import \d/ });
    await expect(dialog.getByRole("alert")).toHaveText(
      "Still to choose: the currency, how amounts are written, how dates are written.",
    );
    await expect(run).toBeDisabled();
    await answer(dialog, { currency: "EUR", amounts: "123.456,00", dates: "dd/mm/yyyy" });
    await expect(dialog.getByRole("cell", { name: cell }).first()).toBeVisible();
    await run.click();
    await expect(dialog.getByText(/^Imported 1 (expense|entry)\./)).toBeVisible();
  }
});

test("a payment that was imported before isn't added a second time", async ({ page }) => {
  const client = await createClient(page);
  const number = uniq("P").replaceAll(" ", "-");
  await api(page, "POST", "/api/resources/invoices", {
    clientSourceId: client.sourceId,
    invoiceNumber: number,
    createDate: today(),
    status: "sent",
    lines: [{ name: "Design", qty: 1, unitCost: 100 }],
  });
  const csv = `invoice,date,amount,method\n${number},${today()},25.00,Check\n${number},${today()},25.00,Check`;
  const open = async () => {
    const dialog = await openOther(
      page,
      "/payments",
      "Import Payments (CSV)",
      "Import Invoice Payments (CSV)",
      csv,
    );
    // A payment is in its invoice's currency: that isn't asked.
    await expect(dialog.getByLabel("Currency *")).toHaveCount(0);
    return dialog;
  };
  // Two alike in one file are two payments.
  const dialog = await open();
  await dialog.getByRole("button", { name: "Import 2 payments" }).click();
  await expect(dialog.getByText("Imported 2 payments.")).toBeVisible();

  const again = await open();
  await expect(again.getByText("0 ready, 2 to check.")).toBeVisible();
  await expect(again.getByRole("cell", { name: /^Already in BosBooks: the same/ })).toHaveCount(2);
  await expect(again.getByRole("button", { name: "Import 0 payments" })).toBeDisabled();
});

test("a payment is told from credit and from another payment of the same amount", async ({
  page,
}) => {
  const client = await createClient(page);
  const number = uniq("C").replaceAll(" ", "-");
  const create = async (resource: string, body: Record<string, unknown>) =>
    (await api(page, "POST", `/api/resources/${resource}`, body)).data as { sourceId: string };
  const invoice = await create("invoices", {
    clientSourceId: client.sourceId,
    invoiceNumber: number,
    createDate: today(),
    status: "sent",
    lines: [{ name: "Design", qty: 1, unitCost: 200 }],
  });
  const note = await create("creditNotes", { clientSourceId: client.sourceId, amount: "50.00" });
  await api(page, "POST", `/api/resources/invoices/${invoice.sourceId}/actions/apply_credit`, {
    creditNoteSourceId: note.sourceId,
  });
  await create("payments", {
    invoiceSourceId: invoice.sourceId,
    amount: "50.00",
    date: today(),
    type: "Bank Transfer",
  });
  const dialog = await openOther(
    page,
    "/payments",
    "Import Payments (CSV)",
    "Import Invoice Payments (CSV)",
    `invoice,date,amount,method,reference\n${number},${today()},50.00,Check,\n${number},${today()},50.00,Bank Transfer,\n,,,,wire-9`,
  );
  await expect(dialog.getByText("1 ready, 1 to check.")).toBeVisible();
  await expect(dialog.getByRole("row").filter({ hasText: IN_BOOKS })).toContainText(
    "Bank Transfer",
  );
  await expect(dialog.getByText("1 line left out: nothing in the columns chosen")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Import 1 payment" })).toBeEnabled();
});

test("a number that another invoice has, or that lost its zeros, isn't imported unasked", async ({
  page,
}) => {
  const { organization, sourceId: clientSourceId } = await createClient(page);
  const digits = Number(String(Date.now()).slice(-6)) + 10;
  const lines = [{ name: "Hosting", qty: 1, unitCost: 100 }];
  const add = (invoiceNumber: string, createDate: string) =>
    api(page, "POST", "/api/resources/invoices", {
      clientSourceId,
      invoiceNumber,
      status: "sent",
      createDate,
      lines,
    });
  await add(`TAKEN-${digits}`, "2025-09-01");
  await add(`000${digits}`, "2025-09-25");
  // The one before it is another invoice of that day, and a wrong row with its number changes nothing.
  const dialog = await openImport(
    page,
    `invoice number,issue date,client,amount
TAKEN-${digits},2025-10-01,${organization},100.00
000${digits},2025-09-25,${organization},125.00
${digits - 1},2025-09-25,${organization},100.00
${digits},2025-09-25,${organization},100.00
`,
  );
  await expect(
    dialog.getByText("1 ready, 1 to check, 2 can't be imported.", { exact: false }),
  ).toBeVisible();
  const row = (text: string) => dialog.getByRole("row").filter({ hasText: text });
  await expect(row(`TAKEN-${digits}`)).toContainText("an invoice with this number");
  await expect(row(`TAKEN-${digits}`).getByRole("checkbox")).toHaveCount(0);
  await expect(row(IN_BOOKS)).toContainText(String(digits));
  await expect(row(IN_BOOKS).getByRole("checkbox")).not.toBeChecked();
});

test("a draft and archived income that are in the books aren't added again", async ({ page }) => {
  const client = await createClient(page);
  const csv = `Date,Client,Amount\n2026-03-04,${client.organization},50`;
  const dialog = await openImport(page, csv);
  await dialog.getByRole("button", { name: "Import 1 invoice" }).click();
  await expect(dialog.getByText(/^Imported 1 draft/)).toBeVisible();
  const again = await openImport(page, csv);
  await expect(again.getByText("0 ready, 1 to check.")).toBeVisible();
  await expect(again.getByRole("cell", { name: IN_BOOKS })).toBeVisible();

  const source = uniq("Field Stand");
  const { data } = await api(page, "POST", "/api/resources/otherIncomes", {
    sourceName: source,
    date: "2026-01-10",
    amount: "250.00",
    currencyCode: "USD",
  });
  await api(page, "PUT", `/api/resources/otherIncomes/${data.sourceId}`, { visibilityState: 2 });
  const income = await openOther(
    page,
    "/payments",
    "Import Other Income (CSV)",
    "Import Other Income (CSV)",
    `date,source,amount,tax name,tax percent,tax amount\n2026-01-10,${source},250,Tax A,5,11.90`,
  );
  await answer(income, PLAIN);
  await expect(income.getByRole("cell", { name: IN_BOOKS })).toBeVisible();
  // What the file leaves out is shown before it is stored.
  await expect(income.getByRole("cell", { name: "Bank Transfer" })).toBeVisible();
  await expect(income.getByRole("cell", { name: "Tax A (5%) $11.90" })).toBeVisible();
  await expect(income.getByRole("cell", { name: "Jan 10, 2026" })).toBeVisible();
});

test("only the file that was chosen last can be imported", async ({ page }) => {
  const file = (name: string, text: string) => ({
    name,
    mimeType: "text/csv",
    buffer: Buffer.from(text),
  });
  const items = await openOther(
    page,
    "/items",
    "Import Items",
    "Import Items from CSV",
    `Name,Rate,Currency\n${uniq("Example Hook")},0.0055,USD`,
  );
  const run = items.getByRole("button", { name: /^Import \d/ });
  await expect(run).toBeEnabled();
  // As it will be saved, not rounded to cents.
  await expect(items.getByRole("cell", { name: "$0.0055" })).toBeVisible();
  // One that is too large takes the one before it away.
  const input = items.locator('input[type="file"]');
  await input.setInputFiles(file("big.csv", "x".repeat(11 * 1024 * 1024)));
  await expect(items.getByText(/^Couldn't read "big\.csv"/)).toBeVisible();
  await expect(run).toBeDisabled();
  await expect(items.getByLabel("CSV Content")).toHaveValue("");

  // The first file takes longer to read than the second.
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function (this: File) {
      if (this.name === "slow.csv") await new Promise((r) => setTimeout(r, 500));
      return read.call(this);
    };
  });
  const [slow, fast] = [uniq("Slow Hook"), uniq("Fast Hook")];
  await input.setInputFiles(file("slow.csv", `Name,Rate,Currency\n${slow},1.00,USD`));
  await input.setInputFiles(file("fast.csv", `Name,Rate,Currency\n${fast},2.00,USD`));
  await expect(items.getByLabel("CSV Content")).toHaveValue(new RegExp(fast));
  await page.waitForTimeout(700);
  await expect(items.getByLabel("CSV Content")).toHaveValue(new RegExp(fast));
  // So does what is typed or pasted while a file is still being read.
  await input.setInputFiles(file("slow.csv", `Name,Rate,Currency\n${slow},1.00,USD`));
  const pasted = `Name,Rate,Currency\n${uniq("Typed Hook")},3.00,USD`;
  await items.getByLabel("CSV Content").fill(pasted);
  await page.waitForTimeout(700);
  await expect(items.getByLabel("CSV Content")).toHaveValue(pasted);
});

test("items wait for the ones that are there, which would be added again", async ({ page }) => {
  await page.route(/\/api\/resources\/items(\?|$)/, (route) => route.abort());
  const items = await openOther(
    page,
    "/items",
    "Import Items",
    "Import Items from CSV",
    `Name,Rate,Currency\n${uniq("Example Hook")},1.00,USD`,
  );
  await expect(items.getByRole("button", { name: /^Import \d/ })).toBeDisabled();
  await expect(items.getByText(/^Couldn't compare the file with your books/)).toBeVisible({
    timeout: 30_000,
  });
});

test("clients get the currency that is chosen, not the business's own", async ({ page }) => {
  const [name, other] = [uniq("Fir Plum"), uniq("Elm Kite")];
  const dialog = await openOther(
    page,
    "/clients",
    "Import Clients",
    "Import Clients from CSV",
    `Organization,Currency\n${name},\n${other},CAD`,
  );
  await expect(dialog.getByRole("alert")).toHaveText(
    "Still to choose: the currency of rows without one.",
  );
  await expect(dialog.getByRole("button", { name: /^Import \d/ })).toBeDisabled();
  await expect(dialog.getByLabel("Amounts are written")).toHaveCount(0);
  await dialog.getByLabel("Currency of rows without one").selectOption("EUR");
  await dialog.getByRole("button", { name: "Import 2 clients" }).click();
  await expect(dialog.getByText("Imported 2 clients.")).toBeVisible();
  for (const [organization, currency] of [
    [name, "EUR"],
    [other, "CAD"],
  ]) {
    const { data } = await api(
      page,
      "GET",
      `/api/resources/clients?search=${encodeURIComponent(organization)}`,
    );
    expect(data).toContainEqual(expect.objectContaining({ organization, currencyCode: currency }));
  }
});

test("of two price columns, only the one that is read has to fit the format", async ({ page }) => {
  const items = await openOther(
    page,
    "/items",
    "Import Items",
    "Import Items from CSV",
    `Name;Rate;Amount;Currency\n${uniq("Example Hook")};1.250;1,25;KWD`,
  );
  await expect(items.getByRole("alert")).toHaveText("Still to choose: how amounts are written.");
  await expect(items.getByRole("button", { name: "Import 0 items" })).toBeDisabled();
  await answer(items, { amounts: "123,456.00" });
  await expect(items.getByRole("button", { name: "Import 1 item", exact: true })).toBeEnabled();
});

test("a replacement CSV needs its own date order and approval for differences", async ({
  page,
}) => {
  const csv = (n: string) =>
    `Invoice No,Date,Client,Amount,Total\n${n},01/02/2025,Acme,1.200,1.000`;
  const dialog = await openImport(page, csv(uniq("First")).replace("\n", "\r\n"), {
    ...PLAIN,
    amounts: "123.456,00",
    dates: "dd/mm/yyyy",
  });
  const order = dialog.getByLabel("Dates are written");
  await dialog.locator("#invoice-import-notes").selectOption("Client");
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("CSV Content").fill(csv(uniq("Second")));
  await expect(order).toHaveValue("");
  await expect(dialog.getByLabel("Currency *")).toHaveValue("");
  await expect(dialog.getByLabel("Amounts are written")).toHaveValue("");
  await answer(dialog, { currency: "CAD", amounts: "123.456,00", dates: "mm/dd/yyyy" });
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  // The textarea normalizes the upload's CRLF to LF, but the headers are unchanged.
  await expect(dialog.locator("#invoice-import-notes")).toHaveValue("Client");

  // A blank first line doesn't make two different headers the same.
  const third = "\n" + csv(uniq("Third"));
  await dialog.getByLabel("CSV Content").fill(third);
  await dialog.locator("#invoice-import-notes").selectOption("Client");
  await dialog.getByLabel("CSV Content").fill(third.replace("Total", "Notes"));
  await expect(dialog.locator("#invoice-import-notes")).toHaveValue("Notes");
});

test("all differences are visible even past the usual preview limit", async ({ page }) => {
  const prefix = uniq("Mismatch");
  const rows = Array.from({ length: 201 }, (_, i) => `${prefix}-${i},2025-01-01,Acme,120,100`);
  const dialog = await openImport(page, "Invoice No,Date,Client,Amount,Total\n" + rows.join("\n"));
  await expect(dialog.getByText("0 ready, 201 to check.")).toBeVisible();
  await expect(dialog.locator("tbody tr")).toHaveCount(201);
});

test("a phone shows why an invoice can't be imported without scrolling sideways", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const dialog = await openImport(
    page,
    `Invoice Number,Date,Client,Amount\n${uniq("INV20250000").replace(" ", "")},,${uniq("Rocket Supplies")},10\n`,
  );
  const reason = dialog.getByText("Missing issue date").first();
  await reason.scrollIntoViewIfNeeded();
  const [text, list] = [
    await reason.boundingBox(),
    await dialog.locator(".table-wrap").boundingBox(),
  ];
  expect(await dialog.locator(".table-wrap").evaluate((el) => el.scrollLeft)).toBe(0);
  expect(text!.x + text!.width).toBeLessThanOrEqual(list!.x + list!.width);
});

test("dates that could be read two ways are asked about, and Stop keeps what was imported", async ({
  page,
}) => {
  const client = await createClient(page);
  const prefix = uniq("S").replaceAll(" ", "-");
  // Ending in letters, not counting up: a new invoice in a parallel spec takes the number after the
  // last one made, which would be one that this file still needs.
  const numbers = Array.from(
    { length: 30 },
    (_, i) => `${prefix}-${"abcdef"[i % 6]}${"vwxyz"[i % 5]}`,
  );
  const csv = `Invoice Number,Date,Client,Amount\n${numbers
    .map((n) => `${n},03/04/2025,${client.organization},10`)
    .join("\n")}`;

  const dialog = await openImport(page, csv);
  await expect(dialog.getByRole("alert")).toHaveText("Still to choose: how dates are written.");
  await expect(dialog.getByRole("button", { name: /^Import \d/ })).toBeDisabled();
  await dialog.getByLabel("Dates are written").selectOption({ label: "31/01/2026" });
  await expect(dialog.getByText("30 ready.")).toBeVisible();

  // Slowed down, so that Stop lands in the middle.
  await page.route("**/api/resources/invoices", async (route) => {
    await new Promise((r) => setTimeout(r, 100));
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Import 30 invoices" }).click();
  await expect(dialog.getByRole("button", { name: /^Importing [3-9] of 30/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Stop" }).click();
  await expect(dialog.getByText(/^Stopped with \d+ invoices to go/)).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.unroute("**/api/resources/invoices");
  const kept = (await byNumber(page, numbers)).length;
  expect(kept).toBeGreaterThan(2);
  expect(kept).toBeLessThan(30);

  const again = await openImport(page, csv, { ...PLAIN, dates: "dd/mm/yyyy" });
  await again.getByRole("button", { name: `Import ${30 - kept} invoice` }).click();
  await expect(again.getByText(`Skipped ${kept} invoices already in BosBooks.`)).toBeVisible({
    timeout: 30_000,
  });
  expect(await byNumber(page, numbers)).toHaveLength(30);
});
