import { describe, expect, it } from "vite-plus/test";
import {
  CURRENCY_CODES,
  currencyDecimalsProblem,
  currencyMinorUnits,
  isKnownCurrency,
} from "./currencies";

describe("ISO 4217 currencies", () => {
  it("knows current codes and their minor units", () => {
    expect(isKnownCurrency("USD")).toBe(true);
    expect(isKnownCurrency("XYZ")).toBe(false);
    expect(isKnownCurrency("usd")).toBe(false);
    expect(currencyMinorUnits("jpy")).toBe(0);
    expect(currencyMinorUnits("KWD")).toBe(3);
    expect(currencyMinorUnits("EUR")).toBe(2);
    expect(currencyMinorUnits("XYZ")).toBeNull();
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length);
    expect(CURRENCY_CODES.every((c) => /^[A-Z]{3}$/.test(c))).toBe(true);
  });

  it("refuses decimals only in zero-decimal currencies", () => {
    expect(currencyDecimalsProblem("1000.5", "JPY")).toContain("whole numbers");
    expect(currencyDecimalsProblem("1000.00", "JPY")).toBeNull();
    expect(currencyDecimalsProblem(1000, "KRW")).toBeNull();
    expect(currencyDecimalsProblem("10.55", "USD")).toBeNull();
  });
});
