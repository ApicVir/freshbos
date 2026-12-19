// The decimal field used for rates, quantities and amounts (#269).
import { describe, expect, it } from "vite-plus/test";
import type { DecimalRules } from "./decimal-input";
import {
  acceptDecimalText,
  decimalChange,
  decimalTextOf,
  localeDecimalSeparator,
  parseDecimalText,
  tidyDecimalText,
} from "./decimal-input";

const RATE = { allowNegative: true, maxDecimals: 4, maxIntegerDigits: 9 };
const MONEY = { maxDecimals: 2, maxIntegerDigits: 9 };

/** Types `keys` one at a time into a field showing `start`. */
function type(keys: string, rules: DecimalRules = RATE, start = "") {
  let text = start;
  for (const k of keys) text = acceptDecimalText(text + k, text, rules);
  return text;
}

describe("acceptDecimalText", () => {
  it("keeps a partial negative instead of resetting it to 0", () => {
    expect(type("-100")).toBe("-100");
    expect(parseDecimalText(type("-"))).toBe(0);
    expect(type("-", MONEY)).toBe("");
  });

  it("refuses scientific notation and other letters", () => {
    // Typed: the "e" is ignored. Pasted: the whole text is refused.
    expect(type("2e10")).toBe("210");
    expect(acceptDecimalText("2e10", "", RATE)).toBe("");
    expect(acceptDecimalText("1e309", "1", RATE)).toBe("1");
    expect(acceptDecimalText("abc", "5", RATE)).toBe("5");
  });

  it("takes one separator, a dot or a comma, and the allowed decimals", () => {
    expect(type("12.34567")).toBe("12.3456");
    expect(type("12,5")).toBe("12,5");
    expect(parseDecimalText("12,5")).toBe(12.5);
    expect(type("1.2.3")).toBe("1.23");
    expect(type("9.999", MONEY)).toBe("9.99");
  });

  it("caps the digits at 999,999,999 before the separator", () => {
    expect(type("1234567890")).toBe("123456789");
    expect(type("999999999.99", MONEY)).toBe("999999999.99");
  });

  it("a minus only goes first", () => {
    expect(acceptDecimalText("10-", "10", RATE)).toBe("10");
    expect(acceptDecimalText("-10", "10", RATE)).toBe("-10");
  });

  it("cleans pasted amounts with currency symbols and thousands separators", () => {
    expect(acceptDecimalText("$1,234.50", "", MONEY)).toBe("1234.50");
    expect(acceptDecimalText("1.234,50 €", "", MONEY)).toBe("1234.50");
    expect(acceptDecimalText(" 1 000 ", "", MONEY)).toBe("1000");
    // Typed in English, "1,000" is a thousand (a lone comma before three digits groups them).
    expect(parseDecimalText(type("1,000", MONEY))).toBe(1000);
    expect(acceptDecimalText("-$200.00", "", RATE)).toBe("-200.00");
  });

  it("cleans pasted currency codes and accounting negatives, and says why a paste is refused", () => {
    expect(acceptDecimalText("USD 99.99", "", MONEY)).toBe("99.99");
    expect(acceptDecimalText("-$20", "", RATE)).toBe("-20");
    expect(acceptDecimalText("(50.00)", "", RATE)).toBe("-50.00");
    expect(decimalChange("(50.00)", "", MONEY)).toEqual({
      text: "",
      refused: "This amount can't be negative.",
    });
    expect(decimalChange("2e10", "", RATE).refused).toMatch(/Paste a number/);
  });
});

describe("thousands separators, typed (R4 bug 1)", () => {
  it('reads "1,234.50" typed key by key as 1234.50, never 1.23', () => {
    const text = type("1,234.50", MONEY);
    expect(text).toBe("1,234.50");
    expect(parseDecimalText(text)).toBe(1234.5);
    expect(tidyDecimalText(text)).toBe("1234.50");
    expect(parseDecimalText(type("1,234,567.891"))).toBe(1234567.891);
  });

  it("takes the last of two separators as the decimal one, in any locale", () => {
    expect(parseDecimalText("1.234,50", ",")).toBe(1234.5);
    expect(parseDecimalText("1.234,50", ".")).toBe(1234.5);
    expect(parseDecimalText("1,234.50", ",")).toBe(1234.5);
  });

  it("reads a lone separator by the business locale", () => {
    // English: a comma before exactly three digits groups thousands; otherwise it's the decimal.
    expect(parseDecimalText("1,234", ".")).toBe(1234);
    expect(parseDecimalText("12,5", ".")).toBe(12.5);
    expect(parseDecimalText("0,500", ".")).toBe(0.5);
    // German: the comma is the decimal, and a dot before three digits groups thousands.
    expect(parseDecimalText("1,234", ",")).toBe(1.234);
    expect(parseDecimalText("1.234", ",")).toBe(1234);
    expect(parseDecimalText("1.5", ",")).toBe(1.5);
    const de = { ...RATE, decimalSeparator: "," as const };
    expect(parseDecimalText(type("1.234,5", de), ",")).toBe(1234.5);
  });

  it("never drops a digit silently: one it can't take is refused with the reason", () => {
    expect(decimalChange("9.999", "9.99", MONEY)).toEqual({
      text: "9.99",
      refused: "Up to 2 decimals.",
    });
    expect(decimalChange("-", "", MONEY).refused).toBe("This amount can't be negative.");
    // A letter is just ignored.
    expect(decimalChange("9e", "9", MONEY)).toEqual({ text: "9" });
    // Deleting from a stored value with more decimals than the field takes is still allowed.
    expect(acceptDecimalText("12.34", "12.345", MONEY)).toBe("12.34");
    expect(acceptDecimalText("1.345", "12.345", MONEY)).toBe("1.345");
  });

  it("shows a stored number with the locale's decimal separator", () => {
    expect(decimalTextOf(1.234, 4, false, ",")).toBe("1,234");
    expect(parseDecimalText(decimalTextOf(1.234, 4, false, ","), ",")).toBe(1.234);
    expect(decimalTextOf("7.10", 2, false, ",")).toBe("7,10");
    expect(localeDecimalSeparator("de-DE")).toBe(",");
    expect(localeDecimalSeparator("en-US")).toBe(".");
  });
});

describe("tidyDecimalText and decimalTextOf", () => {
  it("tidies the text when the field is left", () => {
    expect(tidyDecimalText("030")).toBe("30");
    expect(tidyDecimalText("12,")).toBe("12");
    expect(tidyDecimalText("-")).toBe("");
    expect(tidyDecimalText(",5")).toBe("0.5");
    expect(tidyDecimalText("-0")).toBe("0");
    expect(tidyDecimalText("-12.50")).toBe("-12.50");
  });

  it("shows a stored number without exponent notation", () => {
    expect(decimalTextOf(12.5)).toBe("12.5");
    expect(decimalTextOf(0.0000001, 4)).toBe("0");
    expect(decimalTextOf(0, 2, true)).toBe("");
    expect(decimalTextOf("7.10")).toBe("7.10");
  });
});
