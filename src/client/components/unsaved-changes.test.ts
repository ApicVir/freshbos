// The invoice and estimate editors ask before leaving with unsaved changes (#523).
import { describe, expect, it } from "vite-plus/test";
import { shouldBlockLeave } from "./unsaved-changes";

describe("shouldBlockLeave", () => {
  const no = () => false;
  const yes = () => true;

  it("never asks when nothing changed", () => {
    expect(shouldBlockLeave("/invoices/new", "/invoices", false, "m", no)).toBe(false);
  });

  it("never asks for the same page (search params only)", () => {
    expect(shouldBlockLeave("/invoices/new", "/invoices/new", true, "m", no)).toBe(false);
  });

  it("stays when the person cancels, leaves when they confirm", () => {
    expect(shouldBlockLeave("/invoices/new", "/invoices", true, "m", no)).toBe(true);
    expect(shouldBlockLeave("/invoices/new", "/invoices", true, "m", yes)).toBe(false);
  });
});
