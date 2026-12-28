import { describe, expect, it } from "vite-plus/test";
import type { TaxSlot } from "./other-income";
import { readImport } from "../../shared/csv-import-test-utils";
import type { CsvAnswers } from "../../shared/csv-import";
import { toCsv } from "../lib/csv";
import type { GenericRow } from "../lib/api";
import { otherIncomeCsvRow } from "./other-income-form";
import {
  OTHER_INCOME_CATEGORIES,
  categoryForSource,
  editIncomeTax,
  otherIncomeCategoryOptions,
  otherIncomeSuggestedTaxes,
  otherIncomeTaxesOf,
  OTHER_INCOME_CSV_FIELDS,
  planOtherIncomeImport,
  pastOtherIncomeSources,
  taxSlotsForNewAmount,
} from "./other-income";

// #362 (reported by tommyent): the Other Income form against FreshBooks' "How do I track other income?".
describe("otherIncomeCategoryOptions", () => {
  it("offers FreshBooks' income types first", () => {
    expect(OTHER_INCOME_CATEGORIES).toEqual([
      "Advertising & Affiliate Income",
      "In-Person Sales",
      "Online Sales",
      "Rental Income",
      "Other",
    ]);
  });
  it("offers an entry's own category, and categories already in use", () => {
    const options = otherIncomeCategoryOptions("Royalties", ["Tips", null, "Online Sales", "Tips"]);
    expect(options).toEqual([...OTHER_INCOME_CATEGORIES, "Royalties", "Tips"]);
    expect(otherIncomeCategoryOptions("")).toEqual(OTHER_INCOME_CATEGORIES);
  });
});

describe("past sources", () => {
  const rows = [
    { sourceName: "Example Shop", categoryName: "Online Sales", date: "2026-01-10" },
    { sourceName: "example shop", categoryName: "In-Person Sales", date: "2026-03-01" },
    { sourceName: "Acme Inc.", categoryName: "Rental Income", date: "2026-02-01" },
    { sourceName: "", categoryName: "Other", date: "2026-04-01" },
  ];
  it("lists each source once, most recent first, with its last category", () => {
    expect(pastOtherIncomeSources(rows)).toEqual([
      { source: "example shop", category: "In-Person Sales" },
      { source: "Acme Inc.", category: "Rental Income" },
    ]);
  });
  it("fills the category of a source used before", () => {
    const sources = pastOtherIncomeSources(rows);
    expect(categoryForSource(sources, " Example Shop ")).toBe("In-Person Sales");
    expect(categoryForSource(sources, "New Source")).toBeNull();
  });
});

describe("otherIncomeTaxesOf", () => {
  it("reads stored taxes and FreshBooks' money objects", () => {
    expect(
      otherIncomeTaxesOf([
        { name: "Sales Tax", percent: "10", amount: "10" },
        { name: "Other", amount: { amount: "1.50", code: "USD" } },
        { name: "Zero", amount: "0" },
        { name: "Exempt", percent: "0", amount: "0.00" },
      ]),
    ).toEqual([
      { name: "Sales Tax", percent: "10", amount: "10.00" },
      { name: "Other", percent: null, amount: "1.50" },
      // A 0% tax counts in the Sales Tax Summary.
      { name: "Exempt", percent: "0", amount: "0.00" },
    ]);
    expect(otherIncomeTaxesOf(null)).toEqual([]);
    expect(otherIncomeTaxesOf('[{"name":"GST","amount":"5"}]')).toHaveLength(1);
  });
});

describe("planOtherIncomeImport", () => {
  const plan = (csv: string, answers?: Partial<CsvAnswers>) =>
    planOtherIncomeImport(readImport(csv, OTHER_INCOME_CSV_FIELDS, answers).rows, [
      { sourceId: "7", name: "Acme Inc." },
    ]);
  const problems = (csv: string, answers?: Partial<CsvAnswers>) =>
    plan(csv, answers).map((r) => r.problem);

  it.each([
    [
      { name: "Tax A", percent: "5", amount: "5.00" },
      { name: "Tax B", percent: "10", amount: "10.00" },
    ],
    [
      { name: "Tax A", percent: null, amount: "5.00" },
      { name: "Tax B", percent: null, amount: "0.50" },
    ],
    [{ name: "Exempt", percent: "0", amount: "0.00" }],
    [{ name: "Tax A", percent: "5", amount: "5.00" }],
  ])("reads the taxes of an exported entry back: %j", (...taxes) => {
    const entry = { date: "2026-03-15", sourceName: "Example Shop", amount: "115.00" };
    const row = { ...entry, currencyCode: "USD", taxesJson: taxes } as unknown as GenericRow;
    const [read] = plan(toCsv([otherIncomeCsvRow(row, new Map())]));
    expect(read.problem).toBeUndefined();
    expect(read.body.taxes).toEqual(taxes);
  });

  it("doesn't choose between two clients with one name", () => {
    const csv = "date,source,client,amount\n2026-03-15,Example Shop,acme inc.,115.00";
    const read = (ids: string[]) =>
      planOtherIncomeImport(
        readImport(csv, OTHER_INCOME_CSV_FIELDS).rows,
        ids.map((sourceId) => ({ sourceId, name: "Acme Inc." })),
      )[0];
    expect(read(["7"])).toMatchObject({ problem: undefined, body: { clientSourceId: "7" } });
    expect(read(["7", "8"]).problem).toContain('More than one client is named "acme inc."');
  });

  it("asks for an amount for each tax when a line has two taxes and one amount", () => {
    expect(
      problems(
        "date,source,amount,taxName,taxPercent,taxAmount\n2026-03-15,Example Shop,115.00,Tax A; Tax B,5; 10,15.00",
      ),
    ).toEqual(["Give an amount for each tax, like 5.00; 10.00"]);
  });

  it("reads amounts in the file's own format", () => {
    const euros = { currency: "EUR", amountFormat: "123.456,00" } as const;
    const file = (amount: string, percent: string) =>
      `date\tsource\tamount\ttaxName\ttaxPercent\ttaxAmount\n2026-03-15\tExample Shop\t${amount}\tTax A; Exempt\t${percent}\t12,50; 0,00`;
    const [row] = plan(file("1.250", "7,5%; 0,00"), euros);
    expect(row.problem).toBeUndefined();
    expect(row.body).toMatchObject({
      amount: "1250.00",
      currencyCode: "EUR",
      taxes: [
        { name: "Tax A", percent: "7.5", amount: "12.50" },
        { name: "Exempt", percent: "0.00", amount: "0.00" },
      ],
    });
    expect(problems(file("USD 1.250", "5; 0"), euros)).toEqual(['Invalid amount "USD 1.250"']);
    expect(problems(file("1.250", "x; 0"), euros)).toEqual(['Invalid tax percent "x"']);
  });

  it("reads an exported file back", () => {
    const rows = plan(
      "date,source,category,client,method,notes,amount,taxName,taxPercent,taxAmount,currency\n2026-03-15,Example Shop,Online Sales,acme inc.,Cash,Weekend market,110.00,Sales Tax,10,10.00,eur\n,,,,,,,,,,\n",
    );
    expect(rows).toEqual([
      {
        line: 2,
        problem: undefined,
        body: {
          sourceName: "Example Shop",
          categoryName: "Online Sales",
          clientSourceId: "7",
          paymentType: "Cash",
          date: "2026-03-15",
          amount: "110.00",
          currencyCode: "EUR",
          taxes: [{ name: "Sales Tax", percent: "10", amount: "10.00" }],
          note: "Weekend market",
        },
      },
    ]);
  });

  it("fills in the category and method, but no currency", () => {
    const csv = 'Date,Source Name,Amount\n2026-03-15,Example Shop,"1,200.50"';
    expect(plan(csv)[0].body).toMatchObject({
      categoryName: "Other",
      paymentType: "Bank Transfer",
      amount: "1200.50",
      taxes: [],
    });
    expect(problems(csv, { currency: "" })).toEqual(["Missing currency"]);
  });

  it("refuses a decimal comma, two amounts in one cell and another currency's sign", () => {
    const amounts = ["12,50", "€0,500", "$12 $34", "£45.00", "₹45.00", "MX$45.00", "R$45.00"];
    for (const amount of amounts)
      expect(problems(`date,source,amount\n2026-03-15,Example Shop,"${amount}"`), amount).toEqual([
        `Invalid amount "${amount}"`,
      ]);
    const tax = (text: string) =>
      plan(`date,source,amount,tax\n2026-03-15,Example Shop,"$1,200.50","${text}"`)[0];
    expect(tax("$ 9,50").problem).toBe('Invalid tax amount "$ 9,50"');
    expect(tax("1,000").body.taxes).toMatchObject([{ amount: "1000.00" }]);
  });

  it("refuses more decimals than the currency keeps instead of rounding them", () => {
    expect(
      problems(
        "date,source,amount,taxName,taxAmount,currency\n2026-01-05,Example Shop,1.005,,,USD\n2026-01-05,Example Shop,10.00,Tax A,0.125,USD\n2026-01-05,Example Shop,100.5,,,JPY",
      ),
    ).toEqual([
      "Enter the amount with no more than 2 decimal places",
      "Tax: Enter the amount with no more than 2 decimal places",
      "JPY amounts are whole numbers: enter the amount with no decimals",
    ]);
  });

  it("says everything that is wrong with a row", () => {
    expect(
      problems(
        "date,source,amount,client,taxAmount\n15/03/2026,Example Shop,10,,\n2026-03-15,,-5,,\n2026-03-15,Example Shop,10,Nobody,\n2026-03-15,Example Shop,10,,12",
      ),
    ).toEqual([
      'Invalid date "15/03/2026" (read as yyyy-mm-dd)',
      "Missing source; The amount must be more than zero",
      'No client named "Nobody"',
      "The tax can't be more than the amount, which includes it",
    ]);
  });
});

describe("taxSlotsForNewAmount", () => {
  it("recalculates the other saved tax when an override changes before the total", () => {
    const saved = [
      { name: "Tax A", percent: "5", amount: "4.00" },
      { name: "Tax B", percent: "10", amount: "10.00" },
    ];
    const suggest = (amount: number, slots: TaxSlot[]) =>
      otherIncomeSuggestedTaxes(amount, slots, () => false);
    const edited = editIncomeTax(saved, suggest(114, saved), 0, { amount: "3", manual: true });
    const next = taxSlotsForNewAmount(edited, suggest(114, edited));
    expect(next.map((s, i) => s.amount || suggest(223, next)[i])).toEqual(["3", "20.00"]);
  });

  it("keeps a manual tax when a partially typed amount happens to match it", () => {
    const slots = [{ name: "GST", percent: "10", amount: "1.00" }];
    // Replace 110 with 1100. While typing 11 the suggested tax is exactly 1.
    const edit = (previous: typeof slots, amount: number) =>
      taxSlotsForNewAmount(
        previous,
        otherIncomeSuggestedTaxes(amount, previous, () => false),
      );
    expect(edit(edit(edit(slots, 110), 1), 11)[0].amount).toBe("1.00");
  });

  it("lets a tax worked out from its rate follow the amount, and keeps one typed by hand", () => {
    const slot = (amount: string) => ({ name: "Sales Tax", percent: "10", amount });
    expect(taxSlotsForNewAmount([slot("10.00")], ["10.00"])).toEqual([slot("")]);
    expect(taxSlotsForNewAmount([slot("7.25")], ["10.00"])).toMatchObject([slot("7.25")]);
    const typed = { ...slot("10.00"), manual: true };
    expect(taxSlotsForNewAmount([typed], ["10.00"])).toEqual([typed]);
    // No rate to work it out from.
    expect(taxSlotsForNewAmount([slot("10.00"), slot("")], [null, null])).toEqual([
      slot("10.00"),
      slot(""),
    ]);
  });
});

describe("otherIncomeSuggestedTaxes (#437)", () => {
  const compound = (name: string) => name === "QST";
  it("gives a 0% tax its zero, and a tax without a rate nothing", () => {
    const slots = [
      { name: "Exempt", percent: "0" },
      { name: "Other", percent: null },
    ];
    expect(otherIncomeSuggestedTaxes(100, slots, compound, "USD")).toEqual(["0.00", null]);
  });

  it("backs one tax out of the amount", () => {
    expect(
      otherIncomeSuggestedTaxes(110, [{ name: "Sales Tax", percent: "10" }], compound),
    ).toEqual(["10.00"]);
  });
  it("adds two plain taxes' rates together", () => {
    expect(
      otherIncomeSuggestedTaxes(
        112,
        [
          { name: "GST", percent: "5" },
          { name: "PST", percent: "7" },
        ],
        compound,
      ),
    ).toEqual(["5.00", "7.00"]);
  });
  it("charges a compound second tax on the amount plus the first, in either slot", () => {
    const gst = { name: "GST", percent: "5" };
    const qst = { name: "QST", percent: "9" };
    expect(otherIncomeSuggestedTaxes(114.45, [gst, qst], compound)).toEqual(["5.00", "9.45"]);
    expect(otherIncomeSuggestedTaxes(114.45, [qst, gst], compound)).toEqual(["9.45", "5.00"]);
  });
  it("takes a tax typed by hand out of the amount before working out the other", () => {
    // 114 with 4 typed for the first: 10% of the 100 left is 10, not 9.91.
    const slots = [
      { name: "Tax A", percent: "5", amount: "4.00" },
      { name: "Tax B", percent: "10", amount: "" },
    ];
    expect(otherIncomeSuggestedTaxes(114, slots, compound)[1]).toBe("10.00");
    // A tax with no rate is always typed, and is taken out the same way.
    const [, rated] = [{ ...slots[0], percent: null }, slots[1]];
    expect(
      otherIncomeSuggestedTaxes(114, [{ ...slots[0], percent: null }, rated], compound)[1],
    ).toBe("10.00");
    // The typed one still says what its own rate gives, so an unchanged tax follows a new amount.
    expect(
      otherIncomeSuggestedTaxes(115, [{ ...slots[0], amount: "5.00" }, slots[1]], compound)[0],
    ).toBe("5.00");
  });
  it("suggests nothing for an empty slot, a tax without a rate, or no amount", () => {
    expect(
      otherIncomeSuggestedTaxes(
        110,
        [
          { name: "", percent: null },
          { name: "Sales Tax", percent: "10" },
        ],
        compound,
      ),
    ).toEqual([null, "10.00"]);
    expect(otherIncomeSuggestedTaxes(110, [{ name: "Levy", percent: null }], compound)).toEqual([
      null,
    ]);
    expect(otherIncomeSuggestedTaxes(null, [{ name: "GST", percent: "5" }], compound)).toEqual([
      null,
    ]);
  });
});

// #460: KWD and the other three-decimal currencies keep their fils on import and on edit.
describe("three-decimal currencies (#460)", () => {
  it("imports a KWD row and its tax to the fils", () => {
    const csv = "date,source,amount,currency,tax amount\n2026-03-01,Workshop,10.505,KWD,0.505";
    const [row] = planOtherIncomeImport(readImport(csv, OTHER_INCOME_CSV_FIELDS).rows, []);
    expect(row.problem).toBeUndefined();
    expect(row.body).toMatchObject({
      amount: "10.505",
      currencyCode: "KWD",
      taxes: [{ amount: "0.505" }],
    });
  });

  it("reads a stored KWD tax without rounding it to cents", () => {
    expect(otherIncomeTaxesOf([{ name: "VAT", percent: "5", amount: "0.505" }])).toEqual([
      { name: "VAT", percent: "5", amount: "0.505" },
    ]);
    expect(otherIncomeTaxesOf([{ name: "GST", amount: "5" }])[0].amount).toBe("5.00");
  });
});
