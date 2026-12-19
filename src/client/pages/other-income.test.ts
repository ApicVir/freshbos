import { describe, expect, it } from "vite-plus/test";
import {
  OTHER_INCOME_CATEGORIES,
  otherIncomeCategoryOptions,
  otherIncomeTaxesOf,
} from "./other-income";

// #362 item 3: an entry's category must be one the form offers, or opening and saving it moved the
// entry to the first category.
describe("otherIncomeCategoryOptions", () => {
  it("offers an entry's own category when it isn't in the list", () => {
    expect(otherIncomeCategoryOptions("Tips")[0]).toBe("Tips");
    expect(otherIncomeCategoryOptions("Online Sales")).toContain("Online Sales");
  });
  it("doesn't repeat a listed category", () => {
    expect(otherIncomeCategoryOptions("Royalties")).toEqual(OTHER_INCOME_CATEGORIES);
    expect(otherIncomeCategoryOptions("")).toEqual(OTHER_INCOME_CATEGORIES);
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
