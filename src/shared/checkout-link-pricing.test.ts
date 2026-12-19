import { describe, expect, it } from "vite-plus/test";
import { checkoutLinkTotalsMinor, checkoutMinorNumber } from "./checkout-link-pricing";
import { moneyText } from "./money";

describe("checkout link totals (#523)", () => {
  it("rounds tax once, exactly, as the server charges it", () => {
    // 8.2 * 7.5 is 61.49999… as a float; the exact tax is 61.5 cents → 62.
    const usd = checkoutLinkTotalsMinor("8.20", 7.5, 0, "USD");
    expect(usd).toEqual({ baseMinor: 820, taxMinor: 62, tipMinor: 0, totalMinor: 882 });
    expect(checkoutMinorNumber(usd.totalMinor, "USD")).toBe(8.82);
  });

  it("keeps a three-decimal currency's fils", () => {
    const kwd = checkoutLinkTotalsMinor("10.555", "5", "1.255", "KWD");
    expect(kwd).toEqual({ baseMinor: 10555, taxMinor: 528, tipMinor: 1255, totalMinor: 12338 });
    expect(checkoutMinorNumber(kwd.taxMinor, "KWD")).toBe(0.528);
    expect(checkoutMinorNumber(kwd.totalMinor - kwd.tipMinor, "KWD")).toBe(11.083);
  });

  it("rounds a whole-unit currency's tax to whole units", () => {
    const jpy = checkoutLinkTotalsMinor("1001", 7.5, 0, "JPY");
    expect(checkoutMinorNumber(jpy.taxMinor, "JPY")).toBe(75);
    expect(checkoutMinorNumber(jpy.totalMinor, "JPY")).toBe(1076);
  });
});

describe("pay page amounts in the currency's decimals (#523)", () => {
  it("sends KWD deposits, partials and tips with three decimals", () => {
    expect(moneyText(24.69 / 2, "KWD")).toBe("12.345");
    expect(moneyText(15.555, "KWD")).toBe("15.555");
    expect(moneyText(1.255, "KWD")).toBe("1.255");
    expect(moneyText(12.5, "USD")).toBe("12.50");
    expect(moneyText(1235, "JPY")).toBe("1235");
  });
});
