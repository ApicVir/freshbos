import { describe, expect, it } from "vite-plus/test";
import {
  OTHER_INCOME_CATEGORIES,
  categoryForSource,
  otherIncomeCategoryOptions,
  otherIncomeSuggestedTaxes,
  otherIncomeTaxesOf,
  parseOtherIncomeCsv,
  pastOtherIncomeSources,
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
      ]),
    ).toEqual([
      { name: "Sales Tax", percent: "10", amount: "10.00" },
      { name: "Other", percent: null, amount: "1.50" },
    ]);
    expect(otherIncomeTaxesOf(null)).toEqual([]);
    expect(otherIncomeTaxesOf('[{"name":"GST","amount":"5"}]')).toHaveLength(1);
  });
});

describe("parseOtherIncomeCsv", () => {
  const opts = { baseCurrency: "USD", clients: [{ sourceId: "7", name: "Acme Inc." }] };
  it("reads an exported file back", () => {
    const { rows, problems } = parseOtherIncomeCsv(
      [
        {
          date: "2026-03-15",
          source: "Example Shop",
          category: "Online Sales",
          client: "acme inc.",
          method: "Cash",
          notes: "Weekend market",
          amount: "110.00",
          taxName: "Sales Tax",
          taxPercent: "10",
          taxAmount: "10.00",
          currency: "eur",
        },
        { date: "", source: "", amount: "" },
      ],
      opts,
    );
    expect(problems).toEqual([]);
    expect(rows).toEqual([
      {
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
    ]);
  });
  it("defaults the category, method and currency", () => {
    const { rows } = parseOtherIncomeCsv(
      [{ Date: "2026-03-15", "Source Name": "Example Shop", Amount: "1,200.50" }],
      opts,
    );
    expect(rows[0]).toMatchObject({
      categoryName: "Other",
      paymentType: "Bank Transfer",
      currencyCode: "USD",
      amount: "1200.50",
      taxes: [],
    });
  });
  it("checks every row before importing any", () => {
    const { rows, problems } = parseOtherIncomeCsv(
      [
        { date: "15/03/2026", source: "Example Shop", amount: "10" },
        { date: "2026-03-15", source: "", amount: "-5" },
        { date: "2026-03-15", source: "Example Shop", amount: "10", client: "Nobody" },
        { date: "2026-03-15", source: "Example Shop", amount: "10", taxAmount: "12" },
      ],
      opts,
    );
    expect(rows).toHaveLength(0);
    expect(problems).toEqual([
      "Line 2: date must be YYYY-MM-DD",
      "Line 3: missing source",
      "Line 3: amount must be a number greater than zero",
      'Line 4: no client named "Nobody"',
      "Line 5: the tax can't be more than the amount, which includes it",
    ]);
    expect(parseOtherIncomeCsv([], opts).problems).toEqual(["No rows found in the CSV"]);
  });
});

describe("otherIncomeSuggestedTaxes (#437)", () => {
  const compound = (name: string) => name === "QST";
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
