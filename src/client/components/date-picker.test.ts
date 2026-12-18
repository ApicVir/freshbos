import { describe, expect, it } from "vite-plus/test";
import { parseTypedDate } from "./inputs";

describe("DatePicker typed entry", () => {
  it("accepts a real calendar date and normalizes it", () => {
    expect(parseTypedDate("2020-12-31")).toBe("2020-12-31");
    expect(parseTypedDate(" 2020/1/5 ")).toBe("2020-01-05");
  });
  it("rejects anything else", () => {
    expect(parseTypedDate("2020-02-30")).toBeNull();
    expect(parseTypedDate("12/31/2020")).toBeNull();
    expect(parseTypedDate("")).toBeNull();
  });
});
