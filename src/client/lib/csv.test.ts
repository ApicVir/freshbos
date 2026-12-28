import { describe, expect, it } from "vite-plus/test";
import { readCsvTable } from "../../shared/csv-import";
import { csvCell, readFileText, toCsv } from "./csv";

describe("csvCell", () => {
  it("neutralises spreadsheet formulas", () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("+1+1")).toBe("'+1+1");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-cmd")).toBe("'-cmd");
    expect(csvCell("\tx")).toBe("'\tx");
  });
  it("keeps plain numbers", () => {
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell(-3)).toBe("-3");
    expect(csvCell("+1,000.00")).toBe('"+1,000.00"');
  });
  it("quotes CR, LF, commas and quotes", () => {
    expect(csvCell("a\rb")).toBe('"a\rb"');
    expect(csvCell("a\nb")).toBe('"a\nb"');
    expect(csvCell("a,b")).toBe('"a,b"');
  });
});

describe("toCsv", () => {
  it("writes only headers when there are no rows", () => {
    expect(toCsv([], ["name", "amount"])).toBe("name,amount");
    expect(toCsv([])).toBe("");
  });
});

it("reads exported text back", () => {
  const { headers, rows } = readCsvTable(toCsv([{ name: "Acme, Inc.", note: "line1\nline2" }]));
  expect([headers, rows[0].cells]).toEqual([
    ["name", "note"],
    ["Acme, Inc.", "line1\nline2"],
  ]);
});

describe("readFileText", () => {
  const read = (...bytes: number[]) => readFileText(new File([new Uint8Array(bytes)], "a.csv"));
  it("reads UTF-8, UTF-16 and what Excel saves on Windows", async () => {
    expect(await read(0x43, 0x61, 0x66, 0xc3, 0xa9)).toBe("Café");
    expect(await read(0xff, 0xfe, 0x43, 0, 0xe9, 0)).toBe("Cé");
    expect(await read(0x43, 0x61, 0x66, 0xe9)).toBe("Café");
  });
});
