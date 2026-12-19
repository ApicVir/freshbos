// The shared date field (#504): one labelled text box for YYYY-MM-DD and a calendar button.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { DatePicker, parseTypedDate, typedDateProblem } from "./date-input";
import { Field } from "./form-bits";

describe("typed dates", () => {
  it("accepts a real calendar date and normalizes it", () => {
    expect(parseTypedDate("2020-12-31")).toBe("2020-12-31");
    expect(parseTypedDate(" 2020/1/5 ")).toBe("2020-01-05");
    expect(parseTypedDate("2024-02-29")).toBe("2024-02-29");
  });

  it("refuses dates that don't exist and anything that isn't a date", () => {
    expect(parseTypedDate("2026-02-30")).toBeNull();
    expect(parseTypedDate("2025-02-29")).toBeNull();
    expect(parseTypedDate("2026-13-01")).toBeNull();
    expect(parseTypedDate("12/31/2020")).toBeNull();
    expect(parseTypedDate("")).toBeNull();
  });

  it("says why, in the API's words for an impossible date", () => {
    expect(typedDateProblem("2026-02-30")).toBe("2026-02-30 isn't a real date.");
    expect(typedDateProblem("2026/2/30")).toBe("2026-02-30 isn't a real date.");
    expect(typedDateProblem("next tuesday")).toMatch(/YYYY-MM-DD/);
    expect(typedDateProblem("2026-02-28")).toBeNull();
    expect(typedDateProblem("")).toBeNull();
  });
});

describe("DatePicker", () => {
  it("is one text box and a Choose date button, with no part names of its own", () => {
    const html = renderToStaticMarkup(
      <DatePicker value="2026-03-31" onChange={() => {}} aria-label="Due Date" />,
    );
    expect(html).toContain('type="text"');
    expect(html).toContain('aria-label="Due Date"');
    expect(html).toContain('value="2026-03-31"');
    expect(html).toContain('placeholder="YYYY-MM-DD"');
    expect(html).toMatch(/<button[^>]*aria-label="Choose date"[^>]*aria-haspopup="dialog"/);
    expect(html).not.toContain('type="date"');
    expect(html).not.toMatch(/aria-label="(Year|Month|Day)"/);
  });

  it("is the control a Field labels (the text box comes before the button)", () => {
    const html = renderToStaticMarkup(
      <Field label="Payment Date" error="Choose a payment date.">
        <DatePicker value="" onChange={() => {}} />
      </Field>,
    );
    expect(html.indexOf("<input")).toBeLessThan(html.indexOf("<button"));
    expect(html).toContain('role="alert">Choose a payment date.</div>');
  });

  it("passes a caller's own invalid state and description to the text box", () => {
    const html = renderToStaticMarkup(
      <DatePicker
        value="2026-01-01"
        onChange={() => {}}
        aria-label="Due"
        aria-invalid
        aria-describedby="due-error"
      />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="due-error"');
  });
});

describe("date fields", () => {
  const CLIENT = path.resolve(import.meta.dirname, "..");
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
  }

  it('use the shared DatePicker, not <input type="date">', () => {
    const found: string[] = [];
    for (const file of sourceFiles(CLIENT)) {
      readFileSync(file, "utf-8")
        .split("\n")
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*")) return;
          if (/type\s*=\s*\{?\s*["'`]date["'`]/.test(line))
            found.push(`${path.relative(CLIENT, file)}:${i + 1}`);
        });
    }
    expect(found).toEqual([]);
  });
});
