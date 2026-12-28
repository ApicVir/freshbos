import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { CHOOSE_DATES, CHOOSE_FORMAT } from "../../shared/csv-amount";
import type { AmountFormat } from "../../shared/csv-amount";
import { parseCsvStatement } from "../../shared/bank-statement-csv";
import type { AmountSign } from "../../shared/bank-statement-csv";

const fixture = (name: string) =>
  readFileSync(path.join(__dirname, "__fixtures__/bank-statements", name), "utf-8");

/** [direction, amount, description] for each row. */
const summary = (name: string, amountSign?: AmountSign) =>
  parseCsvStatement(fixture(name), { amountSign, dateFormat: "mm/dd/yyyy" }).rows.map((r) => [
    r.direction,
    r.amount,
    r.description,
  ]);

/** The amount of a row whose cell this is, negative for money out, or why it can't be read. */
const amountOf = (cell: string) => {
  const [row] = parseCsvStatement(`Date,Amount\n2026-12-01,"${cell}"`, {
    amountSign: "positive-in",
  }).rows;
  if (!row) return null;
  return row.problems.join() || (row.direction === "in" ? row.amount : -row.amount);
};

it.each([
  ["660.00", 660],
  ["-105.00", -105],
  ["+660", 660],
  ["$1,234.56", 1234.56],
  ["-$45.00", -45],
  ["(45.00)", -45],
  ["$(45.00)", -45],
  ["$ (1,045.00)", -1045],
  ["(45.00) USD", -45],
  ["(USD) (45.00)", -45],
  ["US$ 1 234,50", 1234.5],
  ["45.00-", -45],
  ["45.00 DR", -45],
  ["45.00 CR", 45],
  ["CR 45.00", 45],
  ["(USD) 45.00", 45],
  ["Rs. 500", 500],
  ["Fr. 1,234.50", 1234.5],
  [".50", 0.5],
  ["1.234,56", 1234.56],
  ["12,50", 12.5],
  ["1,234,567.89", 1234567.89],
  ["1.234.567,89", 1234567.89],
  ["-12,34,567.00", -1234567],
  // No amount: not a transaction.
  ["", null],
  ["n/a", null],
  ["0.00", null],
])("reads %s as %s", (cell, expected) => {
  expect(amountOf(cell)).toBe(expected);
});

it.each([
  "-12,34,56",
  "1,23.50",
  "1.23.456",
  "12,3456,789",
  "1E+03",
  "1.5e3",
  "1E-02",
  "$12 $34",
  "12-34",
  "12 34",
  "12/34",
  "12 (34)",
  "1234 567",
  "£45.00",
])("refuses %s", (cell) => {
  expect(amountOf(cell)).toBe(`Invalid amount "${cell}"`);
});

describe("bank statement CSV layouts", () => {
  // Was a bug: with one signed Amount column every row was a charge, so a +660 deposit imported
  // as "Money out $660" and the statement could never reconcile.
  it("uses the file's decimal separator for three trailing digits", () => {
    const header = "Date\tDescription\tCurrency\tAmount\n";
    const rows = (other: string) =>
      parseCsvStatement(
        header + "2026-12-01\tDeposit\tKWD\t1,234\n2026-12-02\tShop\tKWD\t" + other,
      ).rows.map((r) => [r.direction, r.amount]);
    expect(rows("-45.00 DR")).toEqual([
      ["in", 1234],
      ["out", 45],
    ]);
    expect(rows("45,00 DR.")).toEqual([
      ["in", 1.234],
      ["out", 45],
    ]);
  });

  it("reads dot groups on whole amounts with a decimal comma", () => {
    const content =
      "Date;Description;Amount\n02.12.2026;Big;1.234.567\n03.12.2026;Shop;1.234\n04.12.2026;Coffee;-45,50";
    expect(parseCsvStatement(content).rows.map((r) => r.amount)).toEqual([1234567, 1234, 45.5]);
    // 1.234 and 4,500 are 1234 and 4.5, or 1.234 and 4500: a semicolon doesn't say which.
    expect(() =>
      parseCsvStatement("Date;Amount\n02.12.2026;1.234\n03.12.2026;-4,500", { currency: "KWD" }),
    ).toThrow(CHOOSE_FORMAT);
  });

  it("refuses amounts that can be read two ways, until the format is given", () => {
    const content = "Date,Description,Amount\n2026-12-01,Fir Plum,1.250\n2026-12-02,Shop,-2.500";
    const read = (amountFormat?: AmountFormat) =>
      parseCsvStatement(content, { currency: "EUR", amountFormat }).rows.map((r) => r.amount);
    expect(() => read()).toThrow(CHOOSE_FORMAT);
    expect(read("123.456,00")).toEqual([1250, 2500]);
    expect(read("123,456.00")).toEqual([1.25, 2.5]);
    // Whole amounts and amounts with cents read one way.
    const one = (amount: string) =>
      parseCsvStatement(`Date,Amount\n2026-12-01,${amount}`, { currency: "EUR" }).rows[0].amount;
    expect(["1250", "12.50", '"12,50"'].map(one)).toEqual([1250, 12.5, 12.5]);
    for (const amount of ["12.500", '"12,500"']) expect(() => one(amount)).toThrow(CHOOSE_FORMAT);
    // A semicolon between the columns says nothing about the amounts.
    expect(() => parseCsvStatement("Date;Amount\n2026-12-01;-1.250")).toThrow(CHOOSE_FORMAT);
  });

  it("refuses dates that can be read two ways, until the format is given", () => {
    const content = "Date,Description,Amount\n05/06/2026,Shop,-10.00\n";
    expect(() => parseCsvStatement(content)).toThrow(CHOOSE_DATES);
    expect(parseCsvStatement(content, { dateFormat: "dd/mm/yyyy" }).rows[0].date).toBe(
      "2026-06-05",
    );
    expect(parseCsvStatement(`${content}13/06/2026,Shop,-10.00\n`).rows[0].date).toBe("2026-06-05");
  });

  it("ignores punctuation in empty credit columns", () => {
    const content =
      "Date\tDebit\tCredit\n2026-12-02\t1,234\tnone, pending\n2026-12-03\t45.00\tnone, pending";
    expect(parseCsvStatement(content).rows[0].amount).toBe(1234);
    expect(
      parseCsvStatement("Date,Debit,Credit\n2026-12-02,25,.").rows.map((r) => [
        r.amount,
        r.problems,
      ]),
    ).toEqual([[25, []]]);
  });

  it("reads a signed Amount column as positive = money in", () => {
    expect(summary("signed-amount.csv")).toEqual([
      ["in", 660, "Deposit Acme Inc"],
      ["out", 105, "Northwind Supplies"],
    ]);
    expect(parseCsvStatement(fixture("signed-amount.csv")).amountSign).toBe("positive-in");
  });

  it("follows an explicit sign convention", () => {
    expect(summary("signed-amount.csv", "positive-out").map((r) => r[0])).toEqual(["out", "in"]);
    expect(summary("signed-amount.csv", "positive-in").map((r) => r[0])).toEqual(["in", "out"]);
  });

  it("checking account with Details and Type columns (Chase style)", () => {
    expect(summary("chase-checking.csv")).toEqual([
      ["in", 2500, "ACME INC PAYROLL PPD ID: 0000000000"],
      ["out", 89.99, "NORTHWIND SUPPLIES 555-0100 ST"],
      ["out", 400, "CHECK 1042"],
    ]);
  });

  it("card with negative charges and a positive payment (Chase card style)", () => {
    expect(summary("chase-card.csv")).toEqual([
      ["out", 4.5, "ACME COFFEE"],
      ["in", 250, "Payment Thank You-Mobile"],
      ["in", 15, "NORTHWIND SUPPLIES"],
    ]);
  });

  it("card with positive charges and a negative payment (Amex style) is detected", () => {
    const parsed = parseCsvStatement(fixture("amex.csv"), { dateFormat: "mm/dd/yyyy" });
    expect(parsed.amountSign).toBe("positive-out");
    expect(summary("amex.csv")).toEqual([
      ["out", 4.5, "ACME COFFEE"],
      ["out", 120, "NORTHWIND SUPPLIES"],
      ["in", 300, "AUTOPAY PAYMENT - THANK YOU"],
      ["in", 20, "NORTHWIND SUPPLIES CREDIT"],
    ]);
  });

  it("card with positive charges (Discover style) is detected", () => {
    expect(summary("discover.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 4.5],
      ["in", 50],
    ]);
  });

  it("separate Debit and Credit columns (Capital One style)", () => {
    expect(summary("capital-one.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 4.5],
      ["in", 75],
    ]);
  });

  it("skips the summary block above the header and the opening balance row (Bank of America style)", () => {
    expect(summary("bofa-checking.csv")).toEqual([
      ["in", 1250, "ACME INC DES:DEPOSIT"],
      ["out", 60.25, "NORTHWIND SUPPLIES PURCHASE"],
    ]);
  });

  it("headerless date, amount, *, blank, description (Wells Fargo style)", () => {
    expect(summary("wells-fargo.csv")).toEqual([
      ["out", 45, "NORTHWIND SUPPLIES PURCHASE"],
      ["in", 660, "ONLINE TRANSFER FROM ACME INC"],
    ]);
  });

  it("Withdrawals and Deposits columns with a balance column", () => {
    expect(summary("withdrawals-deposits.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 1045.1],
      ["in", 660],
    ]);
  });

  it("two description columns and a currency-named amount column (RBC style)", () => {
    expect(summary("rbc.csv")).toEqual([
      ["in", 2500, "Payroll Deposit ACME INC"],
      ["out", 32.1, "Interac purchase NORTHWIND SUPPLIES"],
    ]);
  });

  it("takes a currency named in the amount's header", () => {
    const read = (csv: string) =>
      parseCsvStatement(csv, { currency: "USD" }).rows.map((r) => [r.amount, r.currency]);
    expect(read("Date,Description,Amount (JPY)\n2026-02-01,Paper Co.,-2000")).toEqual([
      [2000, "JPY"],
    ]);
    expect(read("Date,Description,Debit (JPY),Credit (JPY)\n2026-02-01,Paper Co.,2000,")).toEqual([
      [2000, "JPY"],
    ]);
    // Each amount is in the currency of its own column.
    const split = "Date,Description,Debit (CAD),Credit (USD)\n2026-02-01,Paper Co.,";
    expect(read(`${split},100`)).toEqual([[100, "USD"]]);
    const original = "Date,Description,Debit (CAD),Credit (CAD),Amount (USD),Currency";
    expect(read(`${original}\n2026-02-01,Paper Co.,135,,-100,CAD`)).toEqual([[135, "CAD"]]);
    const two = "Date,Description,CAD$,USD$";
    expect(read(`${two}\n2026-02-01,Paper Co.,-150,\n2026-02-02,Paper Co.,,-20`)).toEqual([
      [150, "CAD"],
      [20, "USD"],
    ]);
    // A Currency column says which of the two is the amount.
    expect(read(`${two},Currency\n2026-02-01,Paper Co.,-135,-100,USD`)).toEqual([[100, "USD"]]);
    expect(read(`${two},Currency\n2026-02-01,Paper Co.,-135,,USD`)).toEqual([[135, "CAD"]]);
    // A column that names the currency itself goes before one that doesn't.
    const plain = "Date,Description,Amount,Amount (USD),Currency\n2026-02-01,Paper Co.,-135,-100,";
    expect(read(`${plain}USD`)).toEqual([[100, "USD"]]);
    expect(read(`${plain}CAD`)).toEqual([[135, "CAD"]]);
    // Two columns for money out, and two for money in.
    const twice = "Date,Description,Debit (CAD),Debit (USD),Credit (CAD),Credit (USD)";
    expect(read(`${twice}\n2026-02-01,A,,100,,\n2026-02-02,B,35,,,\n2026-02-03,C,,,,7`)).toEqual([
      [100, "USD"],
      [35, "CAD"],
      [7, "USD"],
    ]);
    for (const head of [twice, "Date,Description,Debit,Debit,Credit,Credit"])
      expect(
        parseCsvStatement(`${head}\n2026-02-01,Paper Co.,135,100,,`).rows[0].problems[0],
      ).toMatch(/choose one of these columns/);
    // Letters that aren't a currency stay part of the name.
    expect(read("Date,Description,Amount (net)\n2026-02-01,Paper Co.,-5")).toEqual([[5, "USD"]]);
  });

  it("refuses an amount cut in two by its own comma", () => {
    const read = (row: string) => parseCsvStatement(`Date,Description,Amount\n${row}`).rows;
    expect(() => read("2026-02-01,Paper Co.,-1,250.50")).toThrow(/Line 2.*quotes/);
    expect(read('2026-02-01,Paper Co.,"-1,250.50"')[0].amount).toBe(1250.5);
    // Some banks end each row with a comma.
    expect(read("2026-02-01,Paper Co.,-250.50,")[0].amount).toBe(250.5);
    // The cell left over can be an empty memo.
    const memo = (row: string) => parseCsvStatement(`Date,Description,Amount,Memo\n${row}`).rows;
    const cuts = ["-1,250.50", "-12,50", "-1250,50", "-1.250,50", "-1250,50 DR", "CR 1,250.50"];
    for (const amount of cuts)
      expect(memo(`2026-02-01,Paper Co.,${amount},`)[0].problems, amount).toEqual([
        `Put quotes around the amount: "${amount}"`,
      ]);
    // Nor is 75 cents out a debit of 0 and a credit of 75.
    expect(
      parseCsvStatement("Date,Description,Debit,Credit\n2026-02-01,Paper Co.,-0,75,").rows[0]
        .problems,
    ).toContain('Put quotes around the amount: "-0,75"');
    // Amounts in quotes of their own were not cut.
    expect(memo('2026-02-01,Paper Co.,"-25","975.00",')[0].amount).toBe(25);
    expect(memo("2026-02-01,Paper Co.,-12,50")[0]).toMatchObject({ amount: 12 });
  });

  it("Money out and Money in columns with a currency column (Monzo style)", () => {
    const rows = parseCsvStatement(fixture("monzo.csv"), { dateFormat: "dd/mm/yyyy" }).rows;
    expect(rows.map((r) => [r.direction, r.amount, r.merchant, r.currency])).toEqual([
      ["out", 4.5, "Acme Coffee", "GBP"],
      ["in", 660, "Acme Inc", "GBP"],
    ]);
  });

  it("semicolon-separated with decimal commas", () => {
    expect(summary("semicolon-decimal-comma.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 1234.56],
      ["in", 660],
    ]);
  });

  it("unsigned amounts with a Dr/Cr column", () => {
    expect(summary("dr-cr-indicator.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 105],
      ["in", 660],
    ]);
    expect(parseCsvStatement(fixture("dr-cr-indicator.csv")).amountSign).toBe("unsigned");
  });

  it("headerless date, description, debit, credit, balance", () => {
    expect(summary("headerless-debit-credit.csv").map((r) => r.slice(0, 2))).toEqual([
      ["out", 105],
      ["in", 660],
    ]);
  });

  it("all-positive amounts with no Dr/Cr column fall back to the description", () => {
    const rows = parseCsvStatement(
      "Date,Description,Amount\n2026-12-01,Acme Coffee,4.50\n2026-12-02,Refund Northwind,10.00\n",
    ).rows;
    expect(rows.map((r) => r.direction)).toEqual(["out", "in"]);
  });

  it("reads a negative Debit as money in when the Debit column also has positive debits (and vice versa for Credit)", () => {
    const csv = [
      "Date,Description,Debit,Credit",
      "2026-02-01,Office Supplies,100.00,",
      "2026-02-02,Debit Reversal,-50.00,",
      "2026-02-03,Client Deposit,,200.00",
      "2026-02-04,Returned Check,,-25.00",
    ].join("\n");
    expect(parseCsvStatement(csv).rows.map((r) => [r.direction, r.amount, r.description])).toEqual([
      ["out", 100, "Office Supplies"],
      ["in", 50, "Debit Reversal"],
      ["in", 200, "Client Deposit"],
      ["out", 25, "Returned Check"],
    ]);
  });

  it("says when the file leaves the direction open", () => {
    const asks = (rows: string) =>
      parseCsvStatement(`Date,Description,Type,Amount\n${rows}`).asksSign;
    expect(asks("2026-12-01,Shop,,-4.50\n2026-12-02,Refund,,10.00")).toBe(true);
    expect(asks("2026-12-01,Shop,,4.50")).toBe(true);
    // One row that says it, says it for every sign. Without signs, each row has to.
    expect(asks("2026-12-01,Shop,DEBIT,-4.50\n2026-12-02,Check 104,CHECK,-10.00")).toBe(false);
    expect(asks("2026-12-01,Shop,DEBIT,4.50\n2026-12-02,Check 104,CHECK,10.00")).toBe(true);
    expect(asks("2026-12-01,Shop,DR,4.50\n2026-12-02,Acme,CR,10.00")).toBe(false);
  });

  it("takes the answer only for the rows that don't say it themselves", () => {
    const csv =
      "Date,Description,Amount,Type\n2026-12-01,Refund,30.99,CREDIT\n2026-12-02,Fee,4.95,DEBIT\n2026-12-03,Dining,12.70,POS";
    const directions = (amountSign: AmountSign) =>
      parseCsvStatement(csv, { amountSign }).rows.map((r) => r.direction);
    expect(directions("auto")).toEqual(["in", "out", "out"]);
    expect(directions("positive-in")).toEqual(["in", "out", "in"]);
    expect(directions("positive-out")).toEqual(["in", "out", "out"]);
  });

  it("takes a lone C or D for credit or debit only when every row says it", () => {
    const directions = (types: string[], amountSign: AmountSign) =>
      parseCsvStatement(
        ["Date,Description,Amount,Type", ...types.map((t) => `2026-12-01,Row,5.00,${t}`)].join(
          "\n",
        ),
        { amountSign },
      ).rows.map((r) => r.direction);
    // Beside other codes, C can mean check and D deposit.
    expect(directions(["POS", "C"], "positive-out")).toEqual(["out", "out"]);
    expect(directions(["ACH", "D"], "positive-in")).toEqual(["in", "in"]);
    expect(directions(["D", "C"], "positive-in")).toEqual(["out", "in"]);
  });

  it("shows what it leaves out, and never drops a payment without a date", () => {
    const { rows, skipped } = parseCsvStatement(
      'Date,Description,Amount,Balance\n2026-12-01,Opening balance,,"1,000.00"\n,Paper Co.,-45.00,955.00\nTotal,,-45.00,\n,Pending,-12.00,',
    );
    expect(rows.map((r) => [r.line, r.problems])).toEqual([[3, ["Missing date"]]]);
    expect(skipped).toEqual([
      { line: 2, text: "2026-12-01 Opening balance 1,000.00" },
      { line: 4, text: "Total -45.00" },
      { line: 5, text: "Pending -12.00" },
    ]);
  });

  it("reads the columns the caller names", () => {
    const content = "Booked,Text,Net,Gross\n2026-12-01,Shop,-10.00,-12.00";
    const columns = { date: "Booked", description: "Text", amount: "Gross" };
    expect(parseCsvStatement(content, { columns }).rows[0]).toMatchObject({
      date: "2026-12-01",
      description: "Shop",
      amount: 12,
    });
    expect(() => parseCsvStatement(content, { columns: { date: "When" } })).toThrow(
      'no column "When". It has: Booked, Text, Net, Gross.',
    );
    // The only column of dates is the date, whatever its name.
    expect(() => parseCsvStatement(content)).toThrow("no amount column");
    expect(() => parseCsvStatement(content.replace(",Net", ",Posted"), {})).toThrow(
      "no amount column",
    );
  });

  it("keeps a payment whose payee has a line break, and reads old Mac line endings", () => {
    for (const content of [
      'Date,Description,Amount\n2026-03-04,"Acme\nBerlin office",-45.00\n2026-03-05,Paper,-5.00\n',
      "Date,Description,Amount\r2026-03-04,Acme,-45.00\r2026-03-05,Paper,-5.00\r",
    ])
      expect(parseCsvStatement(content).rows.map((r) => r.amount)).toEqual([45, 5]);
  });

  const problems = (content: string, opts: Parameters<typeof parseCsvStatement>[1] = {}) =>
    parseCsvStatement(content, { amountSign: "positive-in", ...opts }).rows.map((r) =>
      r.problems.join("; "),
    );

  it("asks which of two amounts is the one, unless they are the same", () => {
    const row = (head: string, cells: string) =>
      `Date,Description,${head}\n2026-02-02,Shop,${cells}`;
    expect(problems(row("CAD$,USD$", "-135,-100"))).toEqual([
      'It has an amount in "CAD$" and in "USD$": choose one of these columns',
    ]);
    const net = row("Amount,Total", "-125.00,-135.00");
    expect(problems(net)[0]).toContain('"Amount" and in "Total"');
    expect(problems(net, { columns: { amount: "Total" } })).toEqual([""]);
    expect(problems(row("Amount,Total", "-125.00,-125.00"))).toEqual([""]);
    expect(problems(row("Amount,Total", "-125,-125.00"))).toEqual([""]);
    expect(problems(row("Amount,Total", "125.00 DR,125.00 CR"))[0]).toContain("choose one");
    expect(problems(row("CAD$,USD$", "-135,"))).toEqual([""]);
  });

  it("refuses an amount in another currency, a cut one and one a spreadsheet lost", () => {
    const amount = (cell: string, extra = "") =>
      problems(
        `Date,Description,Amount${extra && ",Currency"}\n2026-02-02,Shop,${cell}${extra}`,
      )[0];
    expect(amount("-125.00 $ CA", ",USD")).toContain("Invalid amount");
    expect(amount("-125.00 $ CA", ",CAD")).toBe("");
    expect(amount("(125.00")).toContain("Invalid amount");
    expect(amount("125.00)")).toContain("Invalid amount");
    expect(amount("(125.00)")).toBe("");
    expect(amount("#VALUE!")).toContain("Invalid amount");
    expect(amount("#DIV/0!")).toContain("Invalid amount");
  });

  it("finds the first row and the header", () => {
    const rowsOf = (content: string) =>
      parseCsvStatement(content, { amountSign: "positive-in" }).rows.map((r) => [
        r.line,
        r.date,
        r.description,
        r.amount,
      ]);
    // A time beside the date, in a file without a header.
    expect(rowsOf("2026-03-15T02:00:00Z,Shop,-45.00\n2026-03-16T09:30:00Z,Cafe,-5.00")).toEqual([
      [1, "2026-03-15", "Shop", 45],
      [2, "2026-03-16", "Cafe", 5],
    ]);
    // Names with a number in them, under a line of the bank's own.
    expect(
      rowsOf(
        "Example Bank export\nBooked,Description 1,Description 2,Amount\n2026-03-15,Shop,Paper,-45.00",
      ),
    ).toEqual([[3, "2026-03-15", "Shop Paper", 45]]);
    expect(rowsOf('Date, Description, Amount\n2026-03-15, "Shop, Inc.", "-1,045.00"')).toEqual([
      [2, "2026-03-15", "Shop, Inc.", 1045],
    ]);
    expect(
      rowsOf("Example Bank export\nDate,Ref 1,Description,Amount\n2026-03-15,9,Shop,-5"),
    ).toEqual([[3, "2026-03-15", "Shop", 5]]);
    // Without a date it is a transaction all the same, not a header.
    expect(problems(",Shop,-100.00\n2026-01-16,Cafe,-25.00")).toEqual(["Missing date", ""]);
    expect(problems("2026-02-30,Deposit,45.75\n2026-03-16,Cafe,-25.00")[0]).toMatch(/Invalid date/);
  });

  it("takes the only column with dates, and asks when there are two", () => {
    const dates = (content: string) => parseCsvStatement(content).rows.map((r) => r.date);
    const total = "\nClosing balance,,,1500";
    expect(dates(`Booked,Text,Ref,Amount\n2026-02-27,Shop,,-50${total}`)).toEqual(["2026-02-27"]);
    expect(() =>
      dates(`Booked,Text,Settled,Amount\n2026-02-27,Shop,2026-03-02,-50${total}`),
    ).toThrow(/no date column/);
  });

  it("takes a date column by another name when a few other cells look like dates", () => {
    const { rows } = parseCsvStatement(
      "Booked,Text,Reference,Amount\n2026-01-30,Shop,2026-01-28,-15\n2026-02-04,Cafe,A88,-50",
    );
    expect(rows.map((r) => r.date)).toEqual(["2026-01-30", "2026-02-04"]);
  });

  it("finds money out and money in by the column's whole name", () => {
    const read = (head: string, row: string) =>
      parseCsvStatement(`Date,Description,${head}\n2026-02-01,Paper Co.,${row}`).rows.map((r) => [
        r.direction,
        r.amount,
        r.currency,
      ]);
    // A reference isn't money in, whatever it is a reference for.
    expect(read("Debit,Payment Reference,Credit", ",82431,75")).toEqual([["in", 75, "USD"]]);
    expect(read("Withdrawal Amt.,Credit Card No,Deposit Amt.", "20,4321,")).toEqual([
      ["out", 20, "USD"],
    ]);
    // The currency can come first.
    const each = "CAD Debit,USD Debit,CAD Credit,USD Credit";
    expect(read(each, ",75,,")).toEqual([["out", 75, "USD"]]);
    expect(read(each, "35,,,")).toEqual([["out", 35, "CAD"]]);
    expect(read("All Debits,All Credits", "35,")).toEqual([["out", 35, "USD"]]);
    expect(() => read("Payment Reference", "82431")).toThrow("no amount column");
  });

  it("asks which of two amounts it is when only their currencies differ", () => {
    const problems = (head: string, row: string) =>
      parseCsvStatement(`Date,Description,${head}\n2026-02-01,Paper Co.,${row}`).rows[0].problems;
    expect(problems("Amount,Total", "-45,-45.00")).toEqual([]);
    for (const [head, row] of [
      ["Amount,Total", "-45 USD,-45 CAD"],
      ["Amount,Amount (CAD)", "-45,-45.00"],
    ])
      expect(problems(head, row)[0], row).toMatch(/choose one of these columns/);
  });

  it("refuses a row with both money out and money in", () => {
    const { rows } = parseCsvStatement("Date,Debit,Credit\n2026-03-04,45.00,10.00");
    expect(rows[0].problems).toEqual(["It has both money out and money in"]);
  });
});
