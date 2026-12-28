import { describe, expect, it } from "vite-plus/test";
import { toCsv } from "./csv";
import {
  alreadyInBooks,
  csvFormats,
  csvQuestions,
  matchColumns,
  NO_ANSWERS,
  readCsv,
  readCsvRows,
  readCsvTable,
} from "./csv-import";
import type { CsvAnswers, CsvField, CsvReadOptions, RecordKey } from "./csv-import";

/** A file as one object for each row, by its header names. */
const rowsOf = (text: string) => {
  const { headers, rows } = readCsvTable(text);
  return rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r.cells[i] ?? ""])));
};
const linesOf = (text: string) => readCsv(text).records.map((r) => r.line);

describe("a CSV file", () => {
  it("refuses an extra column instead of truncating an unquoted amount", () => {
    const read = (value: string) => rowsOf(`date,source,amount\n2026-02-01,Example Shop,${value}`);
    expect(() => read("12,50")).toThrow(/Line 2.*quotes/);
    expect(read('"1,250.00"')[0].amount).toBe("1,250.00");
    // Some exports end each row with a comma: nothing is lost there.
    expect(read("12.50,")[0].amount).toBe("12.50");
  });

  it(String.raw`reads a line break inside a quoted cell as \n, even in a \r\n file (#704)`, () => {
    const text = 'Name,Notes\r\nAcme,"line one\r\nline two\rthree"\r\nFir Plum,x\r\n';
    expect(rowsOf(text)).toEqual([
      { Name: "Acme", Notes: "line one\nline two\nthree" },
      { Name: "Fir Plum", Notes: "x" },
    ]);
    expect(linesOf(text)).toEqual([1, 2, 5]);
  });

  it("says the line a row starts on, past blank lines and cells of several lines", () => {
    expect(linesOf('A,B\n\n1,"x\ny"\n\n\n,\n3,4')).toEqual([1, 3, 8]);
    expect(linesOf("A,B\r1,2\r3,4\r")).toEqual([1, 2, 3]);
    expect(linesOf("A,B\r\n1,2\n3,4")).toEqual([1, 2, 3]);
    expect(linesOf("sep=;\nA;B\n1;2")).toEqual([2, 3]);
  });

  it("takes a comma that ends every row, but not one that only ends some", () => {
    const rows = "name,rate,note\nCable,1.00,";
    expect(() => rowsOf(`${rows}\nCable,12,50,`)).toThrow(/Line 3.*quotes/);
    expect(rowsOf(`${rows},\nCable,12.50,x,`)[1]).toMatchObject({ rate: "12.50", note: "x" });
  });

  it("reads a quoted cell after a space", () => {
    expect(rowsOf('Name, Rate, Note\nCable, "1,250.00" , "a, ""b""" \n5" pipe, 2, x')).toEqual([
      { Name: "Cable", Rate: "1,250.00", Note: 'a, "b"' },
      { Name: '5" pipe', Rate: "2", Note: "x" },
    ]);
    // Text that only starts with a quoted phrase.
    expect(rowsOf('Name,Note\nCable,"First light" edition')[0].Note).toBe('"First light" edition');
  });

  it("finds what separates the columns", () => {
    expect(rowsOf('\nClient;Note;Amount\nFir Plum;"a; b, c";1.250,00\n')).toEqual([
      { Client: "Fir Plum", Note: "a; b, c", Amount: "1.250,00" },
    ]);
    expect(rowsOf("A\tB\n1,5\t2")).toEqual([{ A: "1,5", B: "2" }]);
    expect(() => rowsOf("Client;Amount\nFir Plum;12;50")).toThrow(/Line 2.*more columns/);
    // What stands in quotes in the header row isn't counted.
    expect(rowsOf('"Amount, net,\nno tax";Client\n12,50;Fir Plum')).toEqual([
      { "Amount, net,\nno tax": "12,50", Client: "Fir Plum" },
    ]);
    // A semicolon inside a file with commas is text.
    expect(rowsOf("Client,Taxes\nFir Plum,5.00; 10.00")).toEqual([
      { Client: "Fir Plum", Taxes: "5.00; 10.00" },
    ]);
  });

  it("reads what spreadsheets write, and refuses what can't be read", () => {
    expect(rowsOf("\ufeffname,amount\nAcme,10")).toEqual([{ name: "Acme", amount: "10" }]);
    expect(rowsOf('name,size\nPipe,5" wide\nHose,3')).toEqual([
      { name: "Pipe", size: '5" wide' },
      { name: "Hose", size: "3" },
    ]);
    expect(() => rowsOf('name,note\nAcme,"open\nFir Plum,x')).toThrow(/never closed/);
    expect(() => rowsOf("n\0a\0m\0e\0")).toThrow(/plain text/);
    const rows = [{ name: "Acme, Inc.", note: "line1\nline2" }];
    expect(rowsOf(toCsv(rows))).toEqual(rows);
  });

  it("keeps two columns with one name apart", () => {
    expect(rowsOf("Amount,Amount,\n1,2,3")).toEqual([
      { Amount: "1", "Amount (2)": "2", "Column 3": "3" },
    ]);
  });
});

const FIELDS: CsvField<"date" | "name" | "amount" | "tax" | "currency" | "note">[] = [
  { key: "date", label: "Date", aliases: ["paid on"], type: "date", required: true },
  { key: "name", label: "Name", aliases: ["client name"], required: true },
  { key: "amount", label: "Amount", aliases: ["total"], type: "amount", required: true },
  { key: "tax", label: "Tax amounts", aliases: [], type: "amount", list: true },
  {
    key: "currency",
    label: "Currency",
    aliases: ["currency code"],
    type: "currency",
    required: true,
  },
  { key: "note", label: "Notes", aliases: ["memo"] },
];
const read = (
  text: string,
  answers: Partial<CsvAnswers> = {},
  options?: CsvReadOptions<"date" | "name" | "amount" | "tax" | "currency" | "note">,
) => {
  const table = readCsvTable(text);
  return readCsvRows(
    table,
    FIELDS,
    matchColumns(table.headers, FIELDS),
    {
      ...NO_ANSWERS,
      currency: "USD",
      amountFormat: "123,456.00",
      dateFormat: "yyyy-mm-dd",
      ...answers,
    },
    options,
  );
};

describe("a file's rows", () => {
  it("finds a column by its name, however it is written", () => {
    expect(matchColumns(["currency_code", "Paid On", "*ClientName", "TOTAL"], FIELDS)).toEqual({
      date: "Paid On",
      name: "*ClientName",
      amount: "TOTAL",
      tax: "",
      currency: "currency_code",
      note: "",
    });
  });

  it("asks for what the file doesn't say", () => {
    const asks = (csv: string, groupBy?: "name") => {
      const table = readCsvTable(csv);
      return csvQuestions(table, FIELDS, matchColumns(table.headers, FIELDS), groupBy);
    };
    expect(asks("Date,Name,Amount,Currency\n01/05/2026,Acme,5,USD")).toEqual({
      currency: false,
      amountFormat: true,
      dateFormat: true,
      date: false,
    });
    expect(asks("Name\nAcme")).toEqual({
      currency: true,
      amountFormat: false,
      dateFormat: false,
      date: true,
    });
    // Some of its rows have no currency; the second here stands with the first.
    const blank = "Date,Name,Amount,Currency\n2026-01-05,Acme,5,USD\n2026-01-05,Acme,5,";
    expect(asks(blank).currency).toBe(true);
    expect(asks(blank, "name").currency).toBe(false);
    // Year first, or with the month's name, a date reads the same in every format.
    expect(asks("Date,Name,Amount\n2026-01-05,Acme,5\n5 Jan 2026,Acme,5").dateFormat).toBe(false);
  });

  it("takes from the file how it is written when it can be read only one way", () => {
    const formats = (rows: string) => {
      const table = readCsvTable(`Date;Name;Amount;Tax amounts\n${rows}`);
      return Object.values(csvFormats(table, FIELDS, matchColumns(table.headers, FIELDS)));
    };
    expect(formats("01/31/2026;Acme;1,250.50;")).toEqual(["123,456.00", "mm/dd/yyyy"]);
    expect(formats("05/06/2026;Acme;1.250;")).toEqual(["ask", "ask"]);
    // One row says it for all of them, and so does one amount of several in a cell.
    expect(formats('05/06/2026;Acme;1.250;\n31/01/2026;Acme;5;"1,50; 2"')).toEqual([
      "123.456,00",
      "dd/mm/yyyy",
    ]);
    expect(formats("2026-01-05;Acme;45,00 DR;")[0]).toBe("123.456,00");
    expect(formats("2026-01-05;Acme;'-45,00;")[0]).toBe("123.456,00");
  });

  it("asks how a price is written when only the quantity beside it could say", () => {
    const fields = [
      { key: "qty", label: "Quantity", type: "quantity", aliases: [] },
      { key: "rate", label: "Rate", type: "amount", aliases: [] },
    ] satisfies CsvField[];
    const format = (row: string) => {
      const table = readCsvTable(`Quantity;Rate\n${row}`);
      return csvFormats(table, fields, matchColumns(table.headers, fields)).amountFormat;
    };
    // Hours from a timer, with a decimal point, beside a German price: 1.200 is 1,200.00.
    expect(format("1.5;1.200")).toBe("ask");
    expect(format("1.5;120")).toBe("123,456.00");
    expect(format("1,5;1.200,00")).toBe("123.456,00");
    expect(format("1.5;1.200,00")).toBe("ask");
  });

  it("reads amounts, dates and currencies as they were said to be written", () => {
    expect(
      read(
        "Date;Name;Amount;Tax amounts;Note\n31/01/2026;Acme;1.250,50;5,00; 10,00;x".replace(
          "5,00; 10,00",
          '"5,00; 10,00"',
        ),
        {
          amountFormat: "123.456,00",
          dateFormat: "dd/mm/yyyy",
          currency: "EUR",
        },
      ),
    ).toEqual([
      {
        line: 2,
        values: {
          date: "2026-01-31",
          name: "Acme",
          amount: "1250.50",
          tax: "5.00;10.00",
          currency: "EUR",
          note: "x",
        },
        problems: [],
      },
    ]);
  });

  it("never fills in a currency, an amount or a date", () => {
    const [row] = read("Date,Name,Amount,Currency\n,Acme,,", { currency: "" });
    expect(row.problems).toEqual(["Missing date", "Missing amount", "Missing currency"]);
    expect(read("Name,Amount\nAcme,5", { date: "2026-03-01" })[0].values.date).toBe("2026-03-01");
    expect(read("Date,Name,Amount\n05/06/2026,Acme,5")[0].problems).toEqual([
      'Invalid date "05/06/2026" (read as yyyy-mm-dd)',
    ]);
    expect(read('Date,Name,Amount\n2026-01-05,Acme,"1.250,00"')[0].problems).toEqual([
      'Invalid amount "1.250,00"',
    ]);
    expect(read("Date,Name,Amount,Currency\n2026-01-05,Acme,5,dollars")[0].problems).toEqual([
      '"DOLLARS" isn\'t a currency code like USD',
    ]);
  });

  it("refuses an amount in another currency than the row's", () => {
    for (const mark of ["£", "₹", "MX$", "R$", "C$", "EUR "])
      expect(read(`Date,Name,Amount\n2026-01-05,Acme,${mark}5`)[0].problems, mark).toHaveLength(1);
    for (const mark of ["$", "US$", "USD ", ""])
      expect(read(`Date,Name,Amount\n2026-01-05,Acme,${mark}5`)[0].problems, mark).toEqual([]);
  });

  it("finds thousands that ended up in the next column", () => {
    const [row] = read("Date,Name,Amount,Notes\n2026-01-05,Acme,1,250.00");
    expect(row.problems).toEqual(['Put quotes around the amount: "1,250.00"']);
    // In a column that isn't imported too, and with three decimals.
    const [unused] = read("Date,Name,Amount,Ref\n2026-01-05,Acme,1,250.00");
    expect(unused.problems).toEqual(['Put quotes around the amount: "1,250.00"']);
    const [dinars] = read("Date,Name,Amount,Notes\n2026-01-05,Acme,1,250.000", { currency: "KWD" });
    expect(dinars.problems).toEqual(['Put quotes around the amount: "1,250.000"']);
    // A note can be a number.
    expect(read("Date,Name,Amount,Notes\n2026-01-05,Acme,45,123")[0].problems).toEqual([]);
  });

  it("finds an amount cut by its comma when every row has a cell too many", () => {
    const problems = (amount: string, answers: Partial<CsvAnswers> = {}) =>
      read(`Date,Name,Amount,Notes\n2026-01-05,Acme,${amount},`, answers)[0].problems;
    const cut = (amount: string) => [`Put quotes around the amount: "${amount}"`];
    for (const amount of ["1,250.50", "$1,250.50", "USD 1,250.50"])
      expect(problems(amount), amount).toEqual(cut(amount));
    for (const amount of ["12,50", "1250,375", "1 250,50", "1250,50 EUR"])
      expect(problems(amount, { amountFormat: "123 456,00", currency: "EUR" }), amount).toEqual(
        cut(amount),
      );
    // Two numbers, not one: as the file writes its amounts, or in quotes of their own.
    expect(problems("12,50")).toEqual([]);
    expect(problems('"1","250.50"')).toEqual([]);
    // Only an amount's own column is looked at.
    const items = "Date,Name,Notes,Amount\n2026-01-05,785,120,8.99,";
    expect(read(items)[0]).toMatchObject({ values: { name: "785", amount: "8.99" }, problems: [] });
  });

  it("reads a dash as no amount", () => {
    expect(read("Date,Name,Amount\n2026-01-05,Acme,-")[0].problems).toEqual(["Missing amount"]);
    expect(read("Date,Name,Amount\n2026-01-05,Acme,$ -")[0].problems).toEqual(["Missing amount"]);
  });

  it("writes an accent as the books do", () => {
    const [row] = read("Date,Name,Amount\n2026-01-05,E\u0301tang,5");
    expect(row.values.name).toBe("\u00c9tang");
  });

  it("leaves what a group's later rows don't repeat to the import", () => {
    const text = "Date,Name,Amount,Currency\n2026-01-05,Acme,80,USD\n,Acme,20,\n,Acme,£20,";
    const none = { currency: "" };
    expect(read(text, none)[1].problems).toEqual(["Missing date", "Missing currency"]);
    const [, second, third] = read(text, none, { groupBy: "name" });
    expect(second).toMatchObject({ values: { currency: "USD", date: "" }, problems: [] });
    expect(third.problems).toEqual(['Invalid amount "£20"']);
  });

  it("takes the ' off that an export puts before a formula", () => {
    expect(read("Date,Name,Amount\n2026-01-05,'+1 Events,5")[0].values.name).toBe("+1 Events");
  });
});

it("leaves as many of a repeated record as the books don't have yet", () => {
  const keys = (...records: string[]) => records.map((record): RecordKey => [record]);
  expect(alreadyInBooks(keys("a", "a", "b", "a"), keys("a", "a", "c"))).toEqual([
    true,
    true,
    false,
    false,
  ]);
  // A check and a transfer of the same amount, and the books have the transfer.
  const [check, transfer] = ["check", "transfer"].map((detail): RecordKey => ["a", detail]);
  expect(alreadyInBooks([check, transfer], [transfer])).toEqual([false, true]);
  expect(alreadyInBooks([check], [transfer])).toEqual([true]);
  // Two checks: the note says which.
  const [first, second] = ["81", "82"].map((note): RecordKey => ["a", "check", note]);
  expect(alreadyInBooks([first, second, second], [second])).toEqual([false, true, false]);
  expect(alreadyInBooks([transfer, first], [second])).toEqual([false, true]);
});
