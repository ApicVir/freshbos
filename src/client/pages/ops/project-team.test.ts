import { describe, expect, it } from "vite-plus/test";
import { projectTeamChanges } from "./project-team";

describe("projectTeamChanges", () => {
  const members = [
    { sourceId: "m1", userSourceId: "u1", assignedProjectIds: ["5"] },
    { sourceId: "m2", userSourceId: "u2", assignedProjectIds: ["5", "7"] },
    { sourceId: "m3", userSourceId: "u3" },
  ];

  it("adds and removes only the project, keeping members' other projects", () => {
    const changes = projectTeamChanges(members, "7", new Set(["u1", "u3"]));
    expect(changes).toEqual([
      { sourceId: "m1", userSourceId: "u1", assignedProjectIds: ["5", "7"] },
      { sourceId: "m2", userSourceId: "u2", assignedProjectIds: ["5"] },
      { sourceId: "m3", userSourceId: "u3", assignedProjectIds: ["7"] },
    ]);
  });

  it("leaves unchanged members out", () => {
    expect(projectTeamChanges(members, "5", new Set(["u1", "u2"]))).toEqual([]);
  });
});
