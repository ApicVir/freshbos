import { describe, expect, it } from "vite-plus/test";
import { documentProjectId, prefilledPoNumber, suggestedPoNumber } from "./po-number";

describe("PO number prefill (#1556)", () => {
  it("suggests the project's PO number ahead of the client's", () => {
    expect(suggestedPoNumber({ clientPoNumber: "PO-100", projectPoNumber: "PRJ-1" })).toBe("PRJ-1");
    expect(suggestedPoNumber({ clientPoNumber: "PO-100", projectPoNumber: " " })).toBe("PO-100");
    expect(suggestedPoNumber({})).toBe("");
  });

  it("finds the one project a document's lines bill", () => {
    expect(documentProjectId([{ projectSourceId: "p1" }, {}, { projectSourceId: "p1" }])).toBe(
      "p1",
    );
    expect(
      documentProjectId([{ projectSourceId: "p1" }, { projectSourceId: "p2" }]),
    ).toBeUndefined();
    expect(documentProjectId([{}])).toBeUndefined();
  });

  it("fills an empty field and replaces its own suggestion, but keeps a typed one", () => {
    expect(prefilledPoNumber("", "", "PO-100")).toBe("PO-100");
    // The client's PO number gives way to the project's once its time is added.
    expect(prefilledPoNumber("PO-100", "PO-100", "PRJ-1")).toBe("PRJ-1");
    // Another client without one clears what was filled in.
    expect(prefilledPoNumber("PO-100", "PO-100", "")).toBe("");
    expect(prefilledPoNumber("TYPED-7", "PO-100", "PRJ-1")).toBe("TYPED-7");
    expect(prefilledPoNumber("TYPED-7", "", "PO-100")).toBe("TYPED-7");
  });
});
