import { describe, expect, it } from "vite-plus/test";
import {
  documentProjectOptions,
  projectAfterClientChange,
  projectChoicesForClient,
} from "./invoice-project";
import { paperDocToUpdateBody } from "../forms";
import type { PaperDocumentData } from "../../components/kit/PaperDocument";
import { nothingUnbilled } from "../ops/generate-invoice-modal";

// The invoice editor's Project setting (#1575) and a blank invoice from a project (#1576).
const projects = documentProjectOptions([
  { sourceId: "p1", title: "Website", clientSourceId: "c1", poNumber: " PRJ-1 " },
  { sourceId: "p2", title: "Logo", clientSourceId: "c1" },
  { sourceId: "p3", title: "Globex site", rawJson: { client_id: 2 } },
]);

describe("project choices", () => {
  it("reads the projects list", () => {
    expect(projects).toEqual([
      { id: "p1", name: "Website", clientId: "c1", poNumber: "PRJ-1" },
      { id: "p2", name: "Logo", clientId: "c1" },
      { id: "p3", name: "Globex site", clientId: "2" },
    ]);
  });

  it("offers only the chosen client's projects, none without a client", () => {
    expect(projectChoicesForClient(projects, "c1").map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(projectChoicesForClient(projects, undefined)).toEqual([]);
    // The project already linked stays listed.
    expect(projectChoicesForClient(projects, "c1", "p3").map((p) => p.id)).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
  });

  it("clears a project that isn't the new client's, or when the client is cleared", () => {
    expect(projectAfterClientChange(projects, "p1", "c1")).toBe("p1");
    expect(projectAfterClientChange(projects, "p1", "2")).toBe("");
    expect(projectAfterClientChange(projects, "p1", undefined)).toBe("");
    // Not loaded yet: kept (the server checks it).
    expect(projectAfterClientChange(projects, "p9", "c1")).toBe("p9");
    expect(projectAfterClientChange(projects, "", "c1")).toBe("");
  });
});

describe("saving the invoice's project", () => {
  const doc = (projectSourceId?: string): PaperDocumentData =>
    ({
      type: "invoice",
      documentNumber: "INV-1",
      issueDate: "2026-01-01",
      client: { id: "c1" },
      lines: [{ name: "Design", rate: 100, qty: 1 }],
      projectSourceId,
      onCancel: () => {},
      onSaveDraft: () => true,
      onSend: () => true,
    }) as unknown as PaperDocumentData;
  const saved = { description: "Design", lines: [], projectSourceId: "p1" };

  it("sends a changed or cleared project, and not an unchanged one", () => {
    expect(paperDocToUpdateBody(doc("p2"), saved).projectSourceId).toBe("p2");
    expect(paperDocToUpdateBody(doc(""), saved).projectSourceId).toBeNull();
    expect("projectSourceId" in paperDocToUpdateBody(doc("p1"), saved)).toBe(false);
  });

  it("leaves the link alone when the editor has no Project setting", () => {
    expect("projectSourceId" in paperDocToUpdateBody(doc(undefined), saved)).toBe(false);
  });
});

describe("nothingUnbilled", () => {
  const preview = { clientSourceId: "c1", currencyCode: "USD", total: 0, entriesCount: 0 };
  it("is true only when the review found nothing to bill", () => {
    const empty = { ok: true, preview: { ...preview, lines: [], alreadyBilled: [] } };
    expect(
      nothingUnbilled({ loading: false, problem: false, result: empty as never, lineCount: 0 }),
    ).toBe(true);
    expect(
      nothingUnbilled({
        loading: false,
        problem: false,
        result: { ok: false, error: "No unbilled time entries selected to generate invoice" },
        lineCount: 0,
      }),
    ).toBe(true);
    expect(
      nothingUnbilled({ loading: true, problem: false, result: empty as never, lineCount: 0 }),
    ).toBe(false);
    expect(
      nothingUnbilled({ loading: false, problem: true, result: empty as never, lineCount: 0 }),
    ).toBe(false);
    expect(
      nothingUnbilled({ loading: false, problem: false, result: empty as never, lineCount: 2 }),
    ).toBe(false);
    const billed = {
      ok: true,
      preview: { ...preview, lines: [], alreadyBilled: [{ projectSourceId: "p1" }] },
    };
    expect(
      nothingUnbilled({ loading: false, problem: false, result: billed as never, lineCount: 0 }),
    ).toBe(false);
    expect(
      nothingUnbilled({
        loading: false,
        problem: false,
        result: { ok: false, error: "Boom" },
        lineCount: 0,
      }),
    ).toBe(false);
  });
});
