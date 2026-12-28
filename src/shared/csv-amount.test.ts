import { describe, expect, it } from "vite-plus/test";
import {
  AMOUNT_FORMATS,
  amountFormatOf,
  CSV_DATE_FORMATS,
  csvDateFormatOf,
  readCsvAmount,
  readCsvDate,
  readCsvPercent,
} from "./csv-amount";

describe("a file's amount format", () => {
  it.each([
    [["1250.00", "10"], "123,456.00"],
    [["1,250.00", "1,000"], "123,456.00"],
    [["1 250.00"], "123 456.00"],
    [["1.250,00", "1.250"], "123.456,00"],
    [["1 250,00", "12,50"], "123 456,00"],
    [["1250", "", "Example"], "123,456.00"],
    // 1,250 or 1.25: another amount in the file has to say which.
    [["1.250"], "ask"],
    [["1,250", "10"], "ask"],
    [["1.250", "10.00"], "123,456.00"],
    // No one format reads both.
    [["1,250.00", "1.250,00"], "ask"],
  ])("%j is %s", (texts, format) => {
    expect(amountFormatOf(texts)).toBe(format);
  });

  it("reads an amount in the chosen format only", () => {
    const read = (text: string) => AMOUNT_FORMATS.map((f) => readCsvAmount(text, f));
    expect(read("1.250")).toEqual(["1.250", "1.250", "1250", null, "1.250"]);
    expect(read("1,250")).toEqual(["1250", null, "1.250", "1.250", null]);
    expect(read("€ 1.250,50")).toEqual([null, null, "1250.50", null, null]);
    expect(read("-1 250.50")).toEqual([null, "-1250.50", null, null, null]);
    expect(read("1250.50")).toEqual(["1250.50", "1250.50", null, null, "1250.50"]);
    expect(read("1'250.50")).toEqual([null, null, null, null, "1250.50"]);
    // Lakhs, as in India.
    expect(read("12,34,567.00")).toEqual(["1234567.00", null, null, null, null]);
    expect(read("1,23.00")).toEqual([null, null, null, null, null]);
    expect(read("1.250.00")).toEqual([null, null, null, null, null]);
  });

  it("reads what stands around an amount, and refuses what isn't one", () => {
    const read = (text: string) => readCsvAmount(text, "123,456.00", "EUR");
    expect(
      [
        "€1,250.50",
        "1,250.50 EUR",
        "(45.00)",
        "45.00-",
        "€-45",
        "45.00 EUR-",
        ".50",
        "€.50",
        "kr. 9",
      ].map(read),
    ).toEqual(["1250.50", "1250.50", "-45.00", "-45.00", "-45", "-45.00", "0.50", "0.50", "9"]);
    for (const text of [
      "USD 50.00",
      "12.50- (refund)",
      "10%",
      "1.5k",
      "12\t345",
      "12\n345",
      "$12 $34",
      "12-34",
      "2026-01-02",
      "",
      "-",
    ])
      expect(read(text), text).toBeNull();
    // Another currency, a debit or credit note, and a point that can be the decimal one.
    for (const text of ["50.00 USD$", "US$50.00", "£50.00", "$ 50.00", "12.50 DR", "EUR.50"])
      expect(read(text), text).toBeNull();
    expect(readCsvAmount("€50.00", "123,456.00", "USD")).toBeNull();
    expect(readCsvAmount("US$50.00", "123,456.00", "CAD")).toBeNull();
    // As BosBooks and spreadsheets write them in other languages.
    expect(
      (
        [
          ["1 250,50 € EUR", "123 456,00", "EUR"],
          ["1 250,50 $ US", "123 456,00", "USD"],
          ["S/ 1,250.50", "123,456.00", "PEN"],
          ["\u200f1,250.50 \u200f₪", "123,456.00", "ILS"],
          ["Rs.1,250.50", "123,456.00", "INR"],
        ] as const
      ).map(([text, format, currency]) => readCsvAmount(text, format, currency)),
    ).toEqual(Array(5).fill("1250.50"));
    expect(["7.5%", "7,5", "7.500", ".5 %", "25 bps", "7 5", ""].map(readCsvPercent)).toEqual([
      "7.5",
      "7.5",
      "7.500",
      "0.5",
      null,
      null,
      null,
    ]);
    expect(readCsvAmount("12\t345.00", "123 456.00")).toBeNull();
    expect(readCsvAmount("12\u202f345,00", "123 456,00")).toBe("12345.00");
  });

  it("knows whose sign stands beside an amount", () => {
    const read = (text: string, currency: string) => readCsvAmount(text, "123,456.00", currency);
    for (const [text, currency] of [
      ["£5", "USD"],
      ["₹5", "USD"],
      ["MX$5", "USD"],
      ["R$5", "USD"],
      ["C$5", "USD"],
      ["NT$5", "USD"],
      ["£5", "CHF"],
      ["US$5", "MXN"],
      ["USD 5", "CAD"],
      ["5 CA$ CAD", "USD"],
      ["USD 5 CA$", "USD"],
    ])
      expect(read(text, currency), `${text} ${currency}`).toBeNull();
    for (const [text, currency] of [
      ["$5", "USD"],
      ["US$5", "USD"],
      ["$5", "CAD"],
      ["C$5", "CAD"],
      ["CA$5", "CAD"],
      ["MX$5", "MXN"],
      ["R$ 5", "BRL"],
      ["RD$5", "DOP"],
      ["NT$5", "TWD"],
      ["¥5", "CNY"],
      ["£5", "GBP"],
      ["kr 5", "SEK"],
      ["Fr. 5", "CHF"],
      ["5 CA$ CAD", "CAD"],
      ["$ CA 5", "CAD"],
      ["5 kr SEK", "SEK"],
    ])
      expect(read(text, currency), `${text} ${currency}`).toBe("5");
  });

  it("reads each way a minus is written, and no minus from a currency in brackets", () => {
    for (const text of ["-5", "\u22125", "\u20135", "\uff0d5", "(5)", "$(5)", "5-"])
      expect(readCsvAmount(text, "123,456.00", "USD"), text).toBe("-5");
    expect(readCsvAmount("(USD) 5", "123,456.00", "USD")).toBe("5");
    expect(readCsvPercent("+7.5%")).toBe("7.5");
  });
});

describe("a file's dates", () => {
  it("are read in the chosen order only", () => {
    const read = (text: string) => CSV_DATE_FORMATS.map((f) => readCsvDate(text, f));
    expect(CSV_DATE_FORMATS).toEqual(["mm/dd/yyyy", "dd/mm/yyyy", "yyyy-mm-dd"]);
    expect(read("05/06/2026")).toEqual(["2026-05-06", "2026-06-05", null]);
    expect(read("13.06.2026")).toEqual([null, "2026-06-13", null]);
    expect(read("26-01-31")).toEqual([null, "2031-01-26", "2026-01-31"]);
    expect(read("5/6/26")).toEqual(["2026-05-06", "2026-06-05", null]);
    expect(read("31/02/2026")).toEqual([null, null, null]);
    // These say which is which.
    for (const text of [
      "2026-01-31",
      "2026/1/31",
      "20260131",
      "2026-01-31T10:30:00Z",
      "2026-01-31 10:30",
      "31 Jan 2026",
      "31-Jan-26",
      "Jan 31, 2026",
      "Sat, January 31 2026",
      "2026-Jan-31",
    ])
      expect(read(text), text).toEqual(Array(3).fill("2026-01-31"));
    for (const text of ["", "Pending", "45678", "2026", "31 Foo 2026", "1/2/3/4", "x".repeat(5000)])
      expect(read(text), text).toEqual([null, null, null]);
  });

  it.each([
    [["2026-01-31", "31 Jan 2026"], "mm/dd/yyyy"],
    [["05/06/2026", "13/06/2026"], "dd/mm/yyyy"],
    [["05/06/2026", "06/13/2026"], "mm/dd/yyyy"],
    [["05.06.2026"], "dd/mm/yyyy"],
    [["04.05.2026", "04.25.2026"], "ask"],
    [["05/05/2026"], "mm/dd/yyyy"],
    [["05/06/2026"], "ask"],
    [["13/06/2026", "06/13/2026"], "ask"],
    [["13-06-26"], "ask"],
    [["24-01-31", "25-01-31"], "ask"],
    [["13/06/26"], "ask"],
    [["13.06.26", "14.06.26"], "dd/mm/yyyy"],
    [["26/04/01", "26/04/02"], "ask"],
    [["06/13/26"], "mm/dd/yyyy"],
  ])("%j is %s", (texts, format) => {
    expect(csvDateFormatOf(texts)).toBe(format);
  });
});
