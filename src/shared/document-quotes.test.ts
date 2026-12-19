import { describe, expect, it } from "vite-plus/test";
import {
  defaultClientEmail,
  defaultDocumentEmail,
  documentTranslator,
  quoteWording,
  resolveDocumentLocale,
  usesQuotes,
} from "./document-i18n";

// #514: FreshBooks calls Estimates "Quotes" when the account language is English (UK).
describe("Quotes for English (UK) accounts", () => {
  it("applies to English (UK) only", () => {
    expect(usesQuotes("en-GB")).toBe(true);
    expect(usesQuotes("en_gb")).toBe(true);
    expect(usesQuotes("en-US")).toBe(false);
    expect(usesQuotes("en-CA")).toBe(false);
    expect(usesQuotes("fr-FR")).toBe(false);
    expect(usesQuotes(null)).toBe(false);
  });

  it("rewords Estimate in any case, with the article", () => {
    expect(quoteWording("New Estimate")).toBe("New Quote");
    expect(quoteWording("All Estimates and Proposals")).toBe("All Quotes and Proposals");
    expect(quoteWording("Here is your estimate 0001.")).toBe("Here is your quote 0001.");
    expect(quoteWording("An estimate, an estimate")).toBe("A quote, a quote");
    expect(quoteWording("ESTIMATE TOTAL")).toBe("QUOTE TOTAL");
    expect(quoteWording("estimated hours")).toBe("estimated hours");
  });

  it("follows the account language: English documents say Quote, other languages are unchanged", () => {
    const uk = resolveDocumentLocale({ businessLocale: "en-GB" });
    expect(uk).toMatchObject({ language: "en", quotes: true });
    expect(documentTranslator(uk.language, uk)("estimateNumber")).toBe("Quote Number");
    const french = resolveDocumentLocale({ clientLanguage: "fr", businessLocale: "en-GB" });
    expect(french.quotes).toBeUndefined();
    expect(documentTranslator(french.language, french)("estimate")).toBe("Devis");
    const us = resolveDocumentLocale({ clientLanguage: "en", businessLocale: "en-US" });
    expect(documentTranslator(us.language, us)("estimate")).toBe("Estimate");
  });

  it("says Quote in the built-in emails", () => {
    const email = defaultDocumentEmail({
      language: "en",
      quotes: true,
      kind: "estimate",
      number: "0007",
      amount: "£100.00",
      businessName: "Acme Inc.",
    });
    expect(email.subject).toContain("Quote");
    expect(email.message).toContain("Here is your quote 0007.");
    expect(email.message).toContain("Quote Total");
    expect(email.message).not.toMatch(/estimate/i);
    expect(
      defaultClientEmail({ language: "en", quotes: true, kind: "comment_reply" }).body,
    ).not.toMatch(/estimate/i);
  });
});
