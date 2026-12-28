import { describe, expect, it } from "vite-plus/test";
import { readImport } from "../../shared/csv-import-test-utils";
import type { CsvAnswers } from "../../shared/csv-import";
import { ITEM_CSV_FIELDS, planItemImport } from "./item-csv";

const plan = (csv: string, existing: string[] = [], answers?: Partial<CsvAnswers>) =>
  planItemImport(readImport(csv, ITEM_CSV_FIELDS, answers).rows, existing);
const problems = (csv: string) => plan(csv, [], { currency: "" }).map((i) => i.problem);

describe("planItemImport (#685)", () => {
  it("reads columns by header name, in any order", () => {
    expect(
      plan(
        'Rate,Name,Description,SKU,Stock,Currency\n10,Acme Widget,desc,SKU1,,usd\n"1,234.50",Acme Big,"has ""quotes""",SKU2,4,USD\n',
      ),
    ).toEqual([
      {
        line: 2,
        name: "Acme Widget",
        description: "desc",
        sku: "SKU1",
        stock: null,
        rate: "10.00",
        currency: "USD",
        problem: undefined,
        exists: false,
      },
      {
        line: 3,
        name: "Acme Big",
        description: 'has "quotes"',
        sku: "SKU2",
        stock: "4",
        rate: "1234.50",
        currency: "USD",
        problem: undefined,
        exists: false,
      },
    ]);
  });

  it("reads Export Items' own headers back", () => {
    expect(
      plan(
        "name,description,sku,current_stock,rate,currency,taxes\nAcme Bolt,,B1,3,2.50,CAD,\n",
      )[0],
    ).toMatchObject({ name: "Acme Bolt", stock: "3", rate: "2.50", currency: "CAD" });
  });

  it("refuses bad rows instead of importing them as $0 or 'Imported Item'", () => {
    expect(
      problems(
        "Name,Rate,Stock,Currency\nAcme Bad,abc,,USD\nAcme Neg,-15,,USD\n,5,,USD\nAcme Yen,1.5,,JPY\nAcme Stock,1,2.5,USD\nAcme Cur,1,,XYZ\nAcme Free,,,USD\nAcme None,1,,\n",
      ),
    ).toEqual([
      'Invalid rate "abc"',
      "The rate -15 can't be negative",
      "Missing name",
      expect.stringMatching(/whole numbers/),
      "The stock 2.5 must be a whole number",
      '"XYZ" isn\'t a currency code like USD',
      "Missing rate",
      "Missing currency",
    ]);
  });

  it("skips items that already exist or repeat in the file", () => {
    const rows = plan("Name,Rate\nAcme Widget,1\nacme widget,2\nAcme New,3\nAcme New,4\n", [
      "ACME WIDGET",
    ]);
    expect(rows.map((i) => i.exists)).toEqual([true, true, false, true]);
  });

  it("keeps a rate to 4 decimals, as an item saved from a line does (#763)", () => {
    expect(problems("Name,Rate,Currency\nAcme Bolt,0.0055,USD\nAcme Nut,12.12345,USD\n")).toEqual([
      undefined,
      "Enter the rate with no more than 4 decimal places",
    ]);
    const rate = (amount: string, currency: string) =>
      plan(`Name,Rate\nAcme Bolt,${amount}\n`, [], { currency })[0].rate;
    expect(rate("0.0055", "USD")).toBe("0.0055");
    // Stored like every amount: a whole-unit currency's rate is kept in cents.
    expect(rate("1500", "JPY")).toBe("1500.00");
    expect(rate("1.5", "KWD")).toBe("1.500");
  });
});
