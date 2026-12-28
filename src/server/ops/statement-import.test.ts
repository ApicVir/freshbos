// Statement files from banks outside the US: day-first dates, a real minus sign, and rows in another
// currency than the account's. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import type { ImportContext } from "../../importers/context";
import { importExpense } from "../../importers/expenses";
import { startFetch } from "../start-test-harness";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
});
afterEach(() => app.close());

const HEADER = "Date,Description,Amount\n";

async function importCsv(content: string, extra: Record<string, unknown> = {}) {
  const res = await app.request("POST", "/api/banking/import-statement", {
    filename: "statement.csv",
    institutionName: "Example Bank",
    autoConvertExpenses: false,
    content,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json;
}
const stored = () =>
  app.db
    .select()
    .from(schema.bankTransactions)
    .all()
    .map((tx) => [tx.date, Number(tx.amount), tx.currencyCode]);
const account = () => app.db.select().from(schema.bankConnections).all()[0];

describe("the dates of a statement", () => {
  const dates = async (...cells: string[]) => {
    await importCsv(HEADER + cells.map((cell, i) => `${cell},Shop ${i},-1${i}.00\n`).join(""));
    return stored().map(([date]) => date);
  };

  it("are all day first when one of them can only be read that way", async () => {
    expect(await dates("05/06/2026", "13/06/2026 09:30", "06/06/2026")).toEqual([
      "2026-06-05",
      "2026-06-13",
      "2026-06-06",
    ]);
  });

  it("are month first when one of them can only be read that way, whatever the business's own format", async () => {
    await app.request("PUT", "/api/settings/business", { dateFormat: "dd/mm/yyyy" });
    expect(await dates("05/06/2026", "06/13/2026")).toEqual(["2026-05-06", "2026-06-13"]);
  });

  it.each([[["05/06/2026", "12/06/2026"]], [["05/06/2026", "13/06/2026", "06/14/2026"]]])(
    "are asked for, and nothing is stored, when they can be read both ways or mix both: %s",
    async (cells) => {
      const content = HEADER + cells.map((cell) => `${cell},Shop,-1.00\n`).join("");
      const res = await app.request("POST", "/api/banking/import-statement", {
        filename: "statement.csv",
        content,
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toContain("dateFormat");
      expect(stored()).toEqual([]);
      expect(account()).toBeUndefined();
    },
  );
});

describe("how a statement writes its amounts", () => {
  const post = (content: string, extra: Record<string, unknown> = {}) =>
    app.request("POST", "/api/banking/import-statement", {
      content,
      defaultCurrency: "EUR",
      autoConvertExpenses: false,
      ...extra,
    });
  const upload = async (content: string, extra: Record<string, string> = {}) => {
    const form = new FormData();
    form.set("file", new File([content], "statement.csv"));
    for (const [key, value] of Object.entries({ defaultCurrency: "EUR", ...extra }))
      form.set(key, value);
    const res = await startFetch(
      app.backend,
      new Request("https://books.example.com/api/banking/import-statement", {
        method: "POST",
        headers: { Cookie: app.getCookie() },
        body: form,
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it("imports only the lines a form names", async () => {
    const content = `${HEADER}2026-05-08,Paper,-45.00\n2026-05-09,Ink,-25.00`;
    expect((await upload(content, { lines: "3" })).status).toBe(400);
    expect(account()).toBeUndefined();
    const res = await upload(content, { lines: "[3]" });
    expect(res).toMatchObject({ status: 200, json: { importedTransactionsCount: 1 } });
  });

  it("is asked before anything is stored, and the same file again adds nothing", async () => {
    const content = `${HEADER}2026-05-08,Paper,-1.250`;
    for (const res of [await post(content), await upload(content)]) {
      expect(res.status).toBe(400);
      expect(res.json.error).toContain("amountFormat");
      expect(account()).toBeUndefined();
    }
    const amountFormat = "123.456,00";
    expect((await upload(content, { amountFormat })).json.importedTransactionsCount).toBe(1);
    for (const res of [
      await post(content, { amountFormat }),
      await upload(content, { amountFormat }),
    ])
      expect(res.json).toMatchObject({ importedTransactionsCount: 0, skippedDuplicatesCount: 1 });
    expect(stored()).toEqual([["2026-05-08", 1250, "EUR"]]);
  });

  it("isn't asked when it shows, also by a form that sends its empty fields", async () => {
    const empty = { amountFormat: "", dateFormat: "", amountSign: "" };
    const content = `${HEADER}2026-05-08,Paper,-12.50`;
    expect((await upload(content, empty)).status).toBe(200);
    expect((await post(content, empty)).json).toMatchObject({ skippedDuplicatesCount: 1 });
  });

  it("can't be given wrongly: a retry with another format would add the payment again", async () => {
    const content = `${HEADER}2026-05-08,Paper,"-1.250,00"`;
    expect((await post(content)).status).toBe(200);
    const again = await post(content, { amountFormat: "123,456.00" });
    expect([again.status, again.json.error]).toEqual([400, 'Line 2: Invalid amount "-1.250,00".']);
    expect(stored()).toEqual([["2026-05-08", 1250, "EUR"]]);
  });

  it("comes with the columns in a form as in JSON", async () => {
    const content = "Date,Description,Amount,Net\n2026-05-08,Paper,-100.00,-93.00";
    const columns = JSON.stringify({ amount: "Net" });
    expect((await upload(content, { columns })).status).toBe(200);
    expect(stored()).toEqual([["2026-05-08", 93, "EUR"]]);
    for (const wrong of ["Net", '{"amont":"Net"}', '["Net"]']) {
      const res = await upload(content, { columns: wrong });
      expect([res.status, res.json.error], wrong).toEqual([400, expect.stringMatching(/columns/)]);
    }
  });

  it("counts the lines of the file, also the blank ones it starts with", async () => {
    const res = await post(`\n\n${HEADER}2026-05-08,Paper,-12.50\n,Shop,-5.00`);
    expect([res.status, res.json.error]).toEqual([400, expect.stringMatching(/^Line 5: /)]);
  });

  it("is an OFX file's own, whatever a caller sends with every file", async () => {
    const res = await post(
      "<OFX><CURDEF>USD<STMTTRN><DTPOSTED>20260508<TRNAMT>-12.50<FITID>a<NAME>Paper</STMTTRN></OFX>",
      { amountFormat: "123.456,00" },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(stored()).toEqual([["2026-05-08", 12.5, "USD"]]);
  });
});

describe("a row that is there with day and month swapped", () => {
  const row = (date: string, text = "Shop", amount = "-10.00") => `${date},${text},${amount}\n`;
  const monthFirst = { dateFormat: "mm/dd/yyyy" };
  const preview = async (content: string) =>
    (
      await app.request("POST", "/api/banking/parse-preview", {
        filename: "statement.csv",
        institutionName: "Example Bank",
        content,
        dateFormat: "dd/mm/yyyy",
      })
    ).json.transactions.map((tx: Record<string, unknown>) => [
      tx.date,
      tx.isDuplicate,
      tx.possibleDuplicateOf,
    ]);
  const june = HEADER + row("05/06/2026") + row("12/06/2026", "Cafe") + row("13/06/2026", "Book");

  it("is left out of the import and named in the preview", async () => {
    await importCsv(HEADER + row("05/06/2026") + row("12/06/2026", "Cafe"), monthFirst);
    expect(await preview(june)).toEqual([
      ["2026-06-05", false, "2026-05-06"],
      ["2026-06-12", false, "2026-12-06"],
      ["2026-06-13", false, null],
    ]);
    const result = await importCsv(june, { autoConvertExpenses: true });
    expect(result).toMatchObject({
      importedTransactionsCount: 1,
      createdExpensesCount: 1,
      skippedDuplicatesCount: 0,
      skippedPossibleDuplicatesCount: 2,
    });
    expect(result.warning).toMatch(/^2 possible duplicates were left out/);
    expect(stored()).toHaveLength(3);
  });

  it("is imported like any other when the caller says so, and then is a plain duplicate", async () => {
    await importCsv(HEADER + row("05/06/2026"), monthFirst);
    const all = { importPossibleDuplicates: true, autoConvertExpenses: true };
    const result = await importCsv(june, all);
    expect(result).toMatchObject({
      importedTransactionsCount: 3,
      createdExpensesCount: 3,
      skippedPossibleDuplicatesCount: 0,
    });
    expect(result.warning).toBeUndefined();
    expect((await preview(june))[0]).toEqual(["2026-06-05", true, null]);
    expect(await importCsv(june, all)).toMatchObject({
      importedTransactionsCount: 0,
      skippedDuplicatesCount: 3,
    });
  });

  it("imports only the lines it is given, and possible duplicates when told to", async () => {
    await importCsv(HEADER + row("05/06/2026") + row("12/06/2026", "Cafe"), monthFirst);
    expect(await importCsv(june, { lines: [2] })).toMatchObject({
      importedTransactionsCount: 0,
      skippedPossibleDuplicatesCount: 1,
    });
    expect(await importCsv(june, { lines: [3], importPossibleDuplicates: true })).toMatchObject({
      importedTransactionsCount: 1,
      skippedPossibleDuplicatesCount: 0,
    });
    expect(stored().map(([date]) => date)).toEqual(["2026-05-06", "2026-12-06", "2026-06-12"]);
  });

  it("only counts with the same amount, direction and text, and a date that reads both ways", async () => {
    await importCsv(HEADER + row("05/06/2026"), monthFirst);
    const others = [
      row("05/06/2026", "Shop", "-10.01"),
      row("05/06/2026", "Shop", "10.00"),
      row("05/06/2026", "Cafe"),
      row("2026-06-05"),
      row("05.06.2026"),
      row("13/06/2026"),
    ];
    const possible = (await preview(HEADER + others.join(""))).map((tx: unknown[]) => tx[2]);
    expect(possible).toEqual([null, null, null, null, null, null]);
  });
});

it.each(["\u2212", "\u2013", "\uFF0D"])("reads %s as a minus: money out", async (minus) => {
  await importCsv(`${HEADER}2026-03-02,Shop,${minus}10.00\n2026-03-03,Globex invoice,20.00\n`);
  // Stored as money out positive, money in negative.
  expect(stored()).toEqual([
    ["2026-03-02", 10, "USD"],
    ["2026-03-03", -20, "USD"],
  ]);
});

describe("an account from a FreshBooks import (#1272)", () => {
  const importExpenses = (...expenses: Array<[id: number, amount: string, date: string]>) => {
    for (const [id, amount, date] of expenses)
      importExpense(
        {
          sqlite: app.sqlite,
          identity: { baseCurrency: "USD" },
          now: "2026-12-01T00:00:00Z",
          overwrites: false,
        } as unknown as ImportContext,
        {
          expenseid: id,
          vendor: `Vendor ${id}`,
          amount: { amount, code: "USD" },
          date,
          bank_name: "First Bank",
          account_name: "Checking",
          transactionid: 500 + id,
          vis_state: 0,
        },
      );
  };
  const intoIt = (content: string, extra = {}) =>
    importCsv(HEADER + content, {
      bankConnectionSourceId: "freshbooks-import:first-bank:checking",
      autoConvertExpenses: true,
      ...extra,
    });
  const expenseCount = () => app.db.select().from(schema.expenses).all().length;

  it("gets its deposits from a statement, without booking its expenses again", async () => {
    importExpenses([1, "20.00", "2026-11-05"], [2, "35.50", "2026-11-12"]);
    const file =
      "2026-11-05,EXAMPLEHOST*INV 4411,-20.00\n2026-11-13,STATIONERY 0042,-35.50\n2026-11-16,MOBILE DEPOSIT,500.00\n";
    const result = await intoIt(file);
    expect(result).toMatchObject({
      importedTransactionsCount: 1,
      createdExpensesCount: 0,
      skippedPossibleDuplicatesCount: 2,
    });
    expect(stored()).toContainEqual(["2026-11-16", -500, "USD"]);
    expect(expenseCount()).toBe(2);

    // The same file again adds nothing.
    expect(await intoIt(file)).toMatchObject({
      importedTransactionsCount: 0,
      createdExpensesCount: 0,
    });
    expect(expenseCount()).toBe(2);
  });

  it("does the same for an OFX file", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    const result = await importCsv(
      "<OFX><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261106<TRNAMT>-20.00<FITID>f-1<NAME>EXAMPLEHOST</STMTTRN>" +
        "<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261106<TRNAMT>20.00<FITID>f-2<NAME>DEPOSIT</STMTTRN></OFX>",
      {
        filename: "statement.ofx",
        bankConnectionSourceId: "freshbooks-import:first-bank:checking",
        autoConvertExpenses: true,
      },
    );
    expect(result).toMatchObject({
      importedTransactionsCount: 1,
      skippedPossibleDuplicatesCount: 1,
    });
    expect(stored().map(([, amount]) => amount)).toEqual([20, -20]);
  });

  it("counts each expense once, for the row closest in date", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    const file = "2026-11-04,SHOP A,-20.00\n2026-11-05,SHOP B,-20.00\n2026-11-30,SHOP C,-20.00\n";
    const preview = await app.request("POST", "/api/banking/parse-preview", {
      content: HEADER + file,
      filename: "statement.csv",
      bankConnectionSourceId: "freshbooks-import:first-bank:checking",
    });
    const rows = (preview.json.data ?? preview.json) as {
      transactions: Array<{ possibleDuplicateOf: string | null }>;
    };
    expect(rows.transactions.map((row) => row.possibleDuplicateOf)).toEqual([
      null,
      "2026-11-05",
      null,
    ]);
    expect(await intoIt(file)).toMatchObject({
      importedTransactionsCount: 2,
      createdExpensesCount: 2,
    });
  });

  it("pairs both weekly charges when the first posts closer to the second expense", async () => {
    importExpenses([1, "20.00", "2026-11-24"], [2, "20.00", "2026-12-01"]);
    const file = "2026-12-05,SHOP B,-20.00\n2026-11-28,SHOP A,-20.00\n";
    expect(await intoIt(file)).toMatchObject({
      skippedPossibleDuplicatesCount: 2,
      createdExpensesCount: 0,
    });
    expect(expenseCount()).toBe(2);
  });

  it("uses a FreshBooks line only once even when two rows also match its vendor", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    const file = "2026-11-05,Vendor 1,-20.00\n".repeat(2);
    expect(await intoIt(file)).toMatchObject({
      importedTransactionsCount: 1,
      createdExpensesCount: 1,
    });
    expect(await intoIt(file)).toMatchObject({ importedTransactionsCount: 0 });
    expect(expenseCount()).toBe(2);
    const longer = file + "2026-11-05,Vendor 1,-20.00\n";
    expect(await intoIt(longer)).toMatchObject({
      importedTransactionsCount: 1,
      createdExpensesCount: 1,
    });
    expect(await intoIt(longer)).toMatchObject({ importedTransactionsCount: 0 });
    expect(expenseCount()).toBe(3);
  });

  it("doesn't reuse a charge when the file also contains the date with day and month swapped", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    const file = "05/11/2026,Vendor 1,-20.00\n11/05/2026,Vendor 1,-20.00\n";
    const intoItMonthFirst = () => intoIt(file, { dateFormat: "mm/dd/yyyy" });
    expect(await intoItMonthFirst()).toMatchObject({
      skippedDuplicatesCount: 1,
      skippedPossibleDuplicatesCount: 0,
      createdExpensesCount: 1,
    });
    expect(await intoItMonthFirst()).toMatchObject({ importedTransactionsCount: 0 });
  });

  it("keeps a different currency even when the vendor, date and number match", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    const result = await importCsv(
      "Date,Description,Amount,Currency\n2026-11-05,Vendor 1,-20.00,EUR\n",
      {
        bankConnectionSourceId: "freshbooks-import:first-bank:checking",
      },
    );
    expect(result.importedTransactionsCount).toBe(1);
    expect(stored()).toContainEqual(["2026-11-05", 20, "EUR"]);
  });

  it("keeps a deposit whose bank FITID happens to be a FreshBooks transaction id", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    const ofx =
      "<OFX><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261106<TRNAMT>500.00<FITID>501<NAME>DEPOSIT</STMTTRN></OFX>";
    expect(await intoIt(ofx, { filename: "statement.ofx" })).toMatchObject({
      importedTransactionsCount: 1,
    });
    expect(await intoIt(ofx, { filename: "statement.ofx" })).toMatchObject({
      importedTransactionsCount: 0,
    });
    expect(stored()).toContainEqual(["2026-11-06", -500, "USD"]);
  });

  it("imports them when the caller says so, and leaves accounts of its own alone", async () => {
    importExpenses([1, "20.00", "2026-11-05"]);
    expect(
      await intoIt("2026-11-06,SHOP A,-20.00\n", { importPossibleDuplicates: true }),
    ).toMatchObject({ importedTransactionsCount: 1, createdExpensesCount: 1 });

    // Rows of an earlier statement are only the same with the same text, as before.
    const own = { accountName: "Own" };
    await importCsv(`${HEADER}2026-11-05,Shop,-9.00\n`, own);
    expect(await importCsv(`${HEADER}2026-11-06,Cafe,-9.00\n`, own)).toMatchObject({
      importedTransactionsCount: 1,
      skippedPossibleDuplicatesCount: 0,
    });
  });
});

describe("an account and its currency", () => {
  const reconcile = () =>
    app.request("POST", "/api/banking/reconciliations", {
      bankConnectionSourceId: account().sourceId,
      statementEndDate: "2026-03-31",
      openingBalance: "0",
      endingBalance: "-10.00",
    });
  const setCurrency = (currencyCode: string) =>
    app.request("PUT", `/api/resources/bankConnections/${account().sourceId}`, { currencyCode });

  it("leaves another currency's transactions out of a reconciliation", async () => {
    await importCsv(
      "Date,Description,Amount,Currency\n2026-03-02,Shop,-10.00,USD\n2026-03-03,Cafe,-20.00,EUR\n",
    );
    const rec = await reconcile();
    expect(rec.status, JSON.stringify(rec.json)).toBe(201);
    const listed = rec.json.transactions as Array<{ currencyCode: string; sourceId: string }>;
    expect(listed.map((tx) => tx.currencyCode)).toEqual(["USD"]);
  });

  it("keeps its currency once it has transactions", async () => {
    await importCsv(`${HEADER}2026-03-02,Shop,-10.00\n`);
    const refused = await setCurrency("EUR");
    expect(refused.status).toBe(409);
    expect(refused.json.error).toMatch(/currency can't change/);
    expect(account().currencyCode).toBe("USD");
    expect((await setCurrency("USD")).status).toBe(200);
  });

  it("can change its currency while it is empty, and a file with no currency takes it", async () => {
    const made = await app.request("POST", "/api/resources/bankConnections", {
      institutionName: "Example Bank",
      accountName: "Travel",
      currencyCode: "USD",
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    expect((await setCurrency("EUR")).status).toBe(200);
    await importCsv(`${HEADER}2026-03-02,Shop,-10.00\n`, {
      bankConnectionSourceId: account().sourceId,
    });
    expect(stored()).toEqual([["2026-03-02", 10, "EUR"]]);
    await importCsv(
      "<OFX><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260303<TRNAMT>-5.00<FITID>f-1<NAME>Cafe</STMTTRN></OFX>",
      { filename: "statement.ofx", bankConnectionSourceId: account().sourceId },
    );
    expect(stored()[1]).toEqual(["2026-03-03", 5, "EUR"]);
  });
});
