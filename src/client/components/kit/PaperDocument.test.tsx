// The read-only document sheet the client portal shows, in the client's language.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PaperDocumentSheet } from "./PaperDocument";
import type { PaperDocumentData } from "./PaperDocument";
import type { DocumentLocale } from "../../../shared/document-i18n";

const data: PaperDocumentData = {
  type: "invoice",
  documentNumber: "0041",
  issueDate: "2026-03-05",
  dueDate: "2026-04-04",
  currencyCode: "EUR",
  client: { organization: "Client Co" },
  company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
  lines: [{ name: "Consulting", rate: 1234.5, qty: 1 }],
  notes: "Merci",
};

function render(documentLocale?: DocumentLocale) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <PaperDocumentSheet data={data} documentLocale={documentLocale} />
    </QueryClientProvider>,
  );
}

describe("PaperDocumentSheet language", () => {
  it("shows a French client's invoice in French, with French dates and numbers", () => {
    const html = render({ language: "fr", locale: "fr-FR" });
    expect(html).toContain("Facturé à");
    expect(html).toContain("Date d&#x27;échéance");
    expect(html).toContain("Numéro de facture");
    expect(html).toContain("Montant dû (EUR)");
    expect(html).toContain("Sous-total");
    expect(html).toContain("4 avr. 2026");
    expect(html).toMatch(/1\s234,50\s€/u);
    expect(html).not.toContain("Billed To");
  });

  it("keeps English labels without a client language", () => {
    const html = render();
    expect(html).toContain("Billed To");
    expect(html).toContain("Amount Due (EUR)");
  });
});
