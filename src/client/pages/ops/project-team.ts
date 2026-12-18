// Project team (FreshBooks: Projects → project → Team, add or remove team members). A member's
// projects live on their team member record (assignedProjectIds, PUT /api/team-members/:id), so
// changing a project's team updates each member whose assignment changed.

export type TeamRecord = {
  sourceId?: unknown;
  userSourceId?: unknown;
  assignedProjectIds?: unknown;
};

export function assignedProjects(member: TeamRecord): string[] {
  return Array.isArray(member.assignedProjectIds) ? member.assignedProjectIds.map(String) : [];
}

/** Whether the member is assigned to the project. */
export function onProject(member: TeamRecord, projectId: string): boolean {
  return assignedProjects(member).includes(projectId);
}

/**
 * The team member updates that make `picked` (user ids) the project's assigned team: members added
 * get the project appended, members removed lose it. Members whose assignment doesn't change are
 * left out, and so are their other projects.
 */
export function projectTeamChanges(
  members: TeamRecord[],
  projectId: string,
  picked: ReadonlySet<string>,
): Array<{ sourceId: string; userSourceId: string; assignedProjectIds: string[] }> {
  const out: Array<{ sourceId: string; userSourceId: string; assignedProjectIds: string[] }> = [];
  for (const m of members) {
    const userSourceId = String(m.userSourceId ?? "");
    const sourceId = String(m.sourceId ?? userSourceId);
    if (!userSourceId) continue;
    const current = assignedProjects(m);
    const was = current.includes(projectId);
    const now = picked.has(userSourceId);
    if (was === now) continue;
    out.push({
      sourceId,
      userSourceId,
      assignedProjectIds: now ? [...current, projectId] : current.filter((id) => id !== projectId),
    });
  }
  return out;
}
