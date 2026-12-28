import { expect, it } from "vite-plus/test";
import { readImport } from "../../shared/csv-import-test-utils";
import { EXPENSE_CSV_FIELDS, importedExpenseBody, planExpenseImport } from "./expense-csv";

const plan = (csv: string, answers = {}) =>
  planExpenseImport(
    readImport(csv, EXPENSE_CSV_FIELDS, answers).rows,
    [
      { sourceId: "c1", name: "Travel" },
      { sourceId: "c0", name: "Uncategorized Expenses" },
    ],
    "c0",
  );

it("reads an expense and its category", () => {
  const [travel, none, blank] = plan(
    "Date,Merchant,Total,Category,Memo\n2026-01-05,Example Air,120.50,travel,Berlin\n2026-01-06,Shop,5,Uncategorized,\n2026-01-07,Shop,5,,",
  );
  expect(importedExpenseBody(travel)).toMatchObject({
    date: "2026-01-05",
    vendor: "Example Air",
    amount: 120.5,
    currencyCode: "USD",
    categorySourceId: "c1",
    notes: "Berlin",
  });
  expect([none.category?.sourceId, blank.category]).toEqual(["c0", null]);
});

it("says everything that is wrong with a row", () => {
  const problems = (csv: string, answers = {}) => plan(csv, answers).map((e) => e.problem);
  expect(
    problems(
      "Date,Vendor,Amount,Category\n05/01/2026,Shop,5,\n2026-01-05,,-5,\n2026-01-05,Shop,5,Fun\n2026-01-05,Shop,5.005,",
    ),
  ).toEqual([
    'Invalid date "05/01/2026" (read as yyyy-mm-dd)',
    "Missing vendor; The amount must be more than zero",
    'No category named "Fun"',
    expect.stringContaining("2 decimal places"),
  ]);
  expect(problems("Date,Vendor,Amount\n2026-01-05,Shop,5.5", { currency: "JPY" })).toEqual([
    expect.stringContaining("whole numbers"),
  ]);
});
