// Projects → project → Team → Manage Team: add or remove team members (owners and admins, who edit
// team members). Employees and contractors see only the projects they're on.
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Modal } from "../../components/form-bits";
import { useToast } from "../../components/toast";
import { onProject, projectTeamChanges } from "./project-team";
import { teamMemberName, useTeamMemberRecords } from "./shared";

const SEES_EVERY_PROJECT = new Set(["owner", "admin", "manager", "accountant"]);

export function ProjectTeamModal({
  projectId,
  projectTitle,
  projectManagerId,
  onClose,
}: {
  projectId: string;
  projectTitle: string;
  projectManagerId: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const records = useTeamMemberRecords();
  const members = records.filter(
    (m) => m.userSourceId && m.status !== "Deleted" && m.status !== "Archived",
  );
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const current =
    picked ??
    new Set(members.filter((m) => onProject(m, projectId)).map((m) => String(m.userSourceId)));
  const [saving, setSaving] = useState(false);

  const toggle = (id: string, on: boolean) => {
    const next = new Set(current);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };

  const save = async () => {
    const changes = projectTeamChanges(members, projectId, current);
    setSaving(true);
    const failed: string[] = [];
    for (const c of changes) {
      const resp = await fetch(`/api/team-members/${encodeURIComponent(c.sourceId)}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignedProjectIds: c.assignedProjectIds }),
      }).catch(() => null);
      const data = resp ? await resp.json().catch(() => ({})) : {};
      if (!resp?.ok || data?.ok === false) {
        const m = members.find((x) => String(x.userSourceId) === c.userSourceId);
        failed.push(`${m ? teamMemberName(m) : "Team member"}: ${data?.error || "not saved"}`);
      }
    }
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["team-members"] }),
      qc.invalidateQueries({ queryKey: ["resource", "projects"] }),
      qc.invalidateQueries({ queryKey: ["resources", "projects"] }),
    ]);
    setSaving(false);
    if (failed.length) {
      toast(`Couldn't update ${failed.join("; ")}`, "error");
      return;
    }
    toast(changes.length ? "Project team updated" : "No changes", "success");
    onClose();
  };

  return (
    <Modal
      title={`Team — ${projectTitle}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={save}>
            {saving ? "Saving…" : "Save Team"}
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Team members on a project can see it and log time to it. Employees and contractors only see
        the projects they're on; owners, admins, managers and accountants see every project.
      </p>
      {members.length === 0 ? (
        <p className="muted">No team members yet. Invite them from Team Members.</p>
      ) : (
        <div style={{ display: "grid", gap: 8 }}>
          {members.map((m) => {
            const id = String(m.userSourceId);
            const isManager = id === projectManagerId;
            const role = String(m.role ?? "");
            return (
              <label
                key={id}
                style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}
              >
                <input
                  type="checkbox"
                  aria-label={teamMemberName(m)}
                  checked={isManager || current.has(id)}
                  disabled={isManager}
                  onChange={(e) => toggle(id, e.target.checked)}
                />
                <span>{teamMemberName(m)}</span>
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {String(m.roleLabel ?? role)}
                  {isManager ? " · Project manager" : ""}
                  {!isManager && SEES_EVERY_PROJECT.has(role) ? " · sees every project" : ""}
                </span>
              </label>
            );
          })}
        </div>
      )}
    </Modal>
  );
}
