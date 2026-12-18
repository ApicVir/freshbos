import { describe, expect, it } from "vite-plus/test";
import type { GenericRow } from "./api";
import {
  clientForProject,
  expenseProjectsForClient,
  projectAfterClientChange,
  validateNewExpenseSearch,
} from "./expense-form";

describe("validateNewExpenseSearch", () => {
  // QA bug: "New Recurring Expense" opened /expenses/new?recurring=%221%22 with Make Recurring off.
  it("turns Make Recurring on however the flag is encoded", () => {
    for (const v of [true, 1, "1", "true", '"1"'])
      expect(validateNewExpenseSearch({ recurring: v })).toEqual({ recurring: true });
  });

  it("leaves it off otherwise", () => {
    for (const v of [undefined, false, 0, "0", "", "yes"])
      expect(validateNewExpenseSearch({ recurring: v })).toEqual({});
  });
});

const projects = [
  { sourceId: "1", title: "Website", clientSourceId: "10" },
  { sourceId: "2", title: "Logo", clientSourceId: "20" },
  { sourceId: "3", title: "Internal", clientSourceId: null },
] as unknown as GenericRow[];

describe("expense project picker", () => {
  // QA bug: the picker listed every client's projects.
  it("lists only the chosen client's projects", () => {
    expect(expenseProjectsForClient(projects, "10").map((p) => p.sourceId)).toEqual(["1"]);
    expect(expenseProjectsForClient(projects, "")).toHaveLength(3);
    // A project already saved on the expense stays listed.
    expect(expenseProjectsForClient(projects, "10", "2").map((p) => p.sourceId)).toEqual([
      "2",
      "1",
    ]);
  });

  it("clears a project that belongs to another client", () => {
    expect(projectAfterClientChange(projects, "1", "20")).toBe("");
    expect(projectAfterClientChange(projects, "2", "20")).toBe("2");
    expect(projectAfterClientChange(projects, "1", "")).toBe("");
    expect(projectAfterClientChange(projects, "3", "")).toBe("3");
    expect(projectAfterClientChange(projects, "", "20")).toBe("");
  });

  it("fills in the client from a picked project", () => {
    expect(clientForProject(projects, "2", "")).toBe("20");
    expect(clientForProject(projects, "3", "10")).toBe("10");
    expect(clientForProject(projects, "", "10")).toBe("10");
  });
});
