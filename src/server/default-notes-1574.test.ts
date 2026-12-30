/**
 * #1574: default notes and terms (FreshBooks' Settings → Invoices). Saved in the invoices section and
 * the business profile's default_notes / default_terms columns, read by the editor through the
 * business profile, and used by invoices generated from time. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessSettings } from "../db/schema";
import { documentDefaultsFor, normalizeDefaultText } from "../shared/document-defaults";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const NOTES = "Pay by bank transfer to Example Bank, account 000-0000.\nThank you!";
const TERMS = "Net 15. A 2% late fee applies after 30 days.";

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = await t.request("POST", "/api/resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  return String(client.json.data.sourceId);
}

const profile = async () => {
  const res = await t!.request("GET", "/api/business-profile");
  return (res.json.data ?? res.json) as Record<string, unknown>;
};

describe("default notes and terms (#1574)", () => {
  it("saves invoice and estimate defaults, and the business profile returns them", async () => {
    await setup();
    expect(await profile()).toMatchObject({ invoiceDefaultNotes: "", invoiceDefaultTerms: "" });

    const saved = await t!.request("PUT", "/api/settings/invoices", {
      defaultNotes: NOTES,
      defaultTerms: TERMS,
      estimateDefaultNotes: "Valid for 30 days.",
      estimateDefaultTerms: "50% deposit to start.",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(await profile()).toMatchObject({
      invoiceDefaultNotes: NOTES,
      invoiceDefaultTerms: TERMS,
      estimateDefaultNotes: "Valid for 30 days.",
      estimateDefaultTerms: "50% deposit to start.",
      // Saving the defaults keeps the payment terms.
      paymentTermsDays: 30,
    });
    // The business profile's typed columns hold the invoice defaults.
    const row = t!.db.select().from(businessSettings).get()!;
    expect(row.defaultNotes).toBe(NOTES);
    expect(row.defaultTerms).toBe(TERMS);

    // Saving the payment terms alone keeps the defaults; blank text clears one.
    await t!.request("PUT", "/api/settings/invoices", { paymentTermsDays: 15 });
    expect((await profile()).invoiceDefaultNotes).toBe(NOTES);
    await t!.request("PUT", "/api/settings/invoices", { defaultNotes: "   " });
    expect((await profile()).invoiceDefaultNotes).toBe("");
    expect(t!.db.select().from(businessSettings).get()!.defaultNotes).toBeNull();
  });

  it("refuses defaults that aren't text", async () => {
    await setup();
    const res = await t!.request("PUT", "/api/settings/invoices", { defaultNotes: 42 });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toContain("Default invoice notes must be text");
  });

  it("invoices generated from time start with the defaults; existing invoices keep theirs", async () => {
    const clientSourceId = await setup();
    const existing = await t!.request("POST", "/api/resources/invoices", {
      clientSourceId,
      lines: [{ name: "Design", qty: 1, unitCost: 100 }],
      notes: "",
    });
    expect(existing.status).toBe(201);
    await t!.request("PUT", "/api/settings/invoices", { defaultNotes: NOTES, defaultTerms: TERMS });

    const entry = await t!.request("POST", "/api/resources/timeEntries", {
      clientSourceId,
      duration: 3600,
      billable: true,
      isLogged: true,
      note: "Support call",
      startedAt: "2026-03-02T12:00:00",
    });
    expect(entry.status, JSON.stringify(entry.json)).toBe(201);
    const gen = await t!.request(
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      {
        clientSourceId,
        rate: 80,
      },
    );
    expect(gen.status, JSON.stringify(gen.json)).toBe(200);
    const inv = (await t!.request("GET", `/api/resources/invoices/${gen.json.invoiceSourceId}`))
      .json.data;
    expect(inv.rawJson.notes).toBe(NOTES);
    expect(inv.rawJson.terms).toBe(TERMS);

    const before = (
      await t!.request("GET", `/api/resources/invoices/${existing.json.data.sourceId}`)
    ).json.data;
    expect(before.rawJson.notes ?? "").toBe("");
  });
});

describe("documentDefaultsFor", () => {
  const profile = {
    invoiceDefaultNotes: "Invoice notes",
    invoiceDefaultTerms: "Invoice terms",
    estimateDefaultNotes: "Estimate notes",
    estimateDefaultTerms: "Estimate terms",
  };
  it("gives invoices theirs, estimates and proposals their own, credit notes none", () => {
    expect(documentDefaultsFor(profile, "invoice")).toEqual({
      notes: "Invoice notes",
      terms: "Invoice terms",
    });
    expect(documentDefaultsFor(profile, "estimate").notes).toBe("Estimate notes");
    expect(documentDefaultsFor(profile, "proposal").terms).toBe("Estimate terms");
    expect(documentDefaultsFor(profile, "credit_note")).toEqual({ notes: "", terms: "" });
  });
  it("keeps text as typed and makes blank or non-text empty", () => {
    expect(normalizeDefaultText("  Line one\nLine two ")).toBe("  Line one\nLine two ");
    expect(normalizeDefaultText(" \n ")).toBe("");
    expect(normalizeDefaultText(null)).toBe("");
  });
});
