/**
 * Projects, the parts beyond the generic resources API (FreshBooks parity,
 * https://support.freshbooks.com/hc/en-us/articles/227401948):
 *
 * - Project manager: one team member per project. Owners, admins and managers choose them; the
 *   project manager sees the project and all of its team's time, as in FreshBooks
 *   (https://support.freshbooks.com/hc/en-us/articles/360004026291). See record-scope.ts.
 * - Convert an estimate to a project (Estimates → More Actions → Convert to Project), or assign it
 *   to an existing project of the same client. The estimate's services carry over to the project.
 * - Client access: the client is invited to the project and sees its discussion and files in their
 *   client account. Discussions live in document-comments.ts, files in document-attachments.ts.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { estimates, projects, projectServices, services } from "../../db/schema";
import { createTypedResource, getResource, inTransaction } from "../repositories/resources";
import { listTeamMembers } from "../services/auth-service";
import { seesAllProjects } from "../../shared/roles";
import { formatMinor, parseMinor } from "../../shared/money";
import { asClientError, isRecord, stringOrNull } from "./domain-shared";
import { assertVisible, scopeWriteBody } from "./record-scope";
import { OpError } from "./types";
import type { OpContext } from "./types";

type ProjectRow = typeof projects.$inferSelect;

/** A project that isn't deleted (vis_state 1). Archived and completed projects still count. */
export function projectIsDeleted(p: Pick<ProjectRow, "rawJson">): boolean {
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  return Number(raw.vis_state ?? raw.visibilityState ?? 0) === 1;
}

/** The projects a client was invited to and can see in their client account. */
export function clientProjects(ctx: Pick<OpContext, "db">, clientSourceId: string): ProjectRow[] {
  return ctx.db
    .select()
    .from(projects)
    .where(and(eq(projects.clientSourceId, clientSourceId), eq(projects.clientAccess, true)))
    .orderBy(asc(projects.title), asc(projects.id))
    .all()
    .filter((p) => !p.internal && !projectIsDeleted(p));
}

/** The client's own project, invited and not deleted, or null. */
export function clientProject(
  ctx: Pick<OpContext, "db">,
  clientSourceId: string,
  projectSourceId: string,
): ProjectRow | null {
  const p = ctx.db.select().from(projects).where(eq(projects.sourceId, projectSourceId)).get();
  if (!p || p.clientSourceId !== clientSourceId || !p.clientAccess || p.internal) return null;
  return projectIsDeleted(p) ? null : p;
}

/**
 * Checks the project manager in a project create or update body. Only owners, admins and managers
 * (roles that see every project) choose one, and it must be an active team member; the body is
 * rewritten to the member's user id. A new project's manager defaults to whoever creates it.
 */
export function checkProjectManager(
  ctx: OpContext,
  body: Record<string, unknown>,
  existing?: Record<string, unknown>,
): void {
  const sent = body.projectManagerId !== undefined || body.project_manager_id !== undefined;
  const value = stringOrNull(body.projectManagerId ?? body.project_manager_id);
  delete body.project_manager_id;
  if (!sent) {
    if (!existing && ctx.session) body.projectManagerId = ctx.session.userSourceId;
    return;
  }
  const current = existing ? stringOrNull(existing.projectManagerId) : null;
  if (value === current) {
    body.projectManagerId = value;
    return;
  }
  const perms = ctx.session?.member.permissions;
  if (!perms || !seesAllProjects(perms))
    throw new OpError(403, "Only owners, admins and managers choose a project's manager");
  if (value === null) {
    body.projectManagerId = null;
    return;
  }
  const member = listTeamMembers(ctx.db).find(
    (m) => m.active && (m.userSourceId === value || m.sourceId === value),
  );
  if (!member) throw new OpError(400, "Choose an active team member as the project manager");
  body.projectManagerId = member.userSourceId;
}

type EstimateWithLines = typeof estimates.$inferSelect & {
  lines?: Array<{ name?: string | null; amount?: string | null }>;
  discountTotal?: string | null;
};

/** The estimate's amount before taxes (lines less discount): what a flat-rate project is billed. */
function estimateSubtotal(est: EstimateWithLines): string {
  const lines = Array.isArray(est.lines) ? est.lines : [];
  const minor =
    lines.reduce((sum, l) => sum + parseMinor(l.amount ?? 0), 0) - parseMinor(est.discountTotal);
  return formatMinor(Math.max(0, minor));
}

/** The business's services named on the estimate's lines (case and spacing ignored). */
function estimateServices(ctx: OpContext, est: EstimateWithLines) {
  const names = new Set(
    (est.lines ?? [])
      .map((l) =>
        String(l.name ?? "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  if (!names.size) return [];
  return ctx.db
    .select()
    .from(services)
    .where(sql`coalesce(${services.visibilityState}, 0) <> 1`)
    .orderBy(asc(services.id))
    .all()
    .filter((s) =>
      names.has(
        String(s.name ?? "")
          .trim()
          .toLowerCase(),
      ),
    );
}

/** Adds services to a project (the rows the project's Services tab and time tracking read). */
function addProjectServices(
  ctx: OpContext,
  projectSourceId: string,
  found: Array<typeof services.$inferSelect>,
): void {
  if (!found.length) return;
  const project = ctx.db
    .select()
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (!project) return;
  const raw = isRecord(project.rawJson) ? project.rawJson : {};
  const list = Array.isArray(raw.services)
    ? [...(raw.services as Array<Record<string, unknown>>)]
    : [];
  const have = new Set(list.map((s) => String(s.id)));
  const existingRows = new Set(
    ctx.db
      .select({ id: projectServices.serviceSourceId })
      .from(projectServices)
      .where(eq(projectServices.projectSourceId, projectSourceId))
      .all()
      .map((r) => r.id),
  );
  for (const s of found) {
    const entry = {
      id: Number(s.sourceId) || s.sourceId,
      name: s.name ?? "",
      billable: s.billable ?? true,
    };
    if (!have.has(String(entry.id))) {
      list.push(entry);
      have.add(String(entry.id));
    }
    if (!existingRows.has(s.sourceId)) {
      ctx.db
        .insert(projectServices)
        .values({
          projectSourceId,
          serviceSourceId: s.sourceId,
          name: s.name,
          billable: s.billable ?? true,
          visState: 0,
          rawJson: { project_id: projectSourceId, service_id: s.sourceId, name: s.name },
        })
        .run();
    }
  }
  ctx.db
    .update(projects)
    .set({ servicesJson: list, rawJson: { ...raw, services: list } })
    .where(eq(projects.sourceId, projectSourceId))
    .run();
}

/**
 * Estimates → More Actions → Convert to Project (FreshBooks: choose hourly or flat rate, then
 * Create Project; the estimate's services are assigned to the project), or Assign to Project when
 * `projectSourceId` names an existing project of the estimate's client. The estimate is linked to
 * the project either way.
 */
export async function convertEstimateToProject(
  ctx: OpContext,
  estimateSourceId: string,
  body: Record<string, unknown>,
) {
  const est = getResource(ctx.db, "estimates", estimateSourceId) as EstimateWithLines | undefined;
  if (!est || (est.visibilityState ?? 0) === 1) throw new OpError(404, "Estimate not found");
  const clientSourceId = est.clientSourceId;
  if (!clientSourceId)
    throw new OpError(400, "Add a client to the estimate before converting it to a project");
  const number = est.estimateNumber || est.sourceId;
  const targetId = stringOrNull(body.projectSourceId);

  if (!targetId && est.projectSourceId) {
    const linked = ctx.db
      .select()
      .from(projects)
      .where(eq(projects.sourceId, est.projectSourceId))
      .get();
    if (linked && !projectIsDeleted(linked))
      throw new OpError(
        409,
        `Estimate ${number} is already part of project ${linked.title ?? ""}`.trim(),
        {
          code: "already_converted",
          projectSourceId: linked.sourceId,
        },
      );
  }

  const found = estimateServices(ctx, est);
  const projectSourceId = await asClientError(() =>
    inTransaction(ctx.db, () => {
      let id: string;
      if (targetId) {
        const existing = getResource(ctx.db, "projects", targetId) as
          | Record<string, unknown>
          | undefined;
        if (!existing || existing.visibilityState === 1)
          throw new OpError(404, "Project not found");
        assertVisible(ctx, "projects", existing);
        scopeWriteBody(ctx, "projects", {}, existing);
        if (existing.clientSourceId !== clientSourceId)
          throw new OpError(400, "Choose a project for the estimate's client");
        id = targetId;
      } else {
        const flat = ["flat_rate", "fixed_price", "flat"].includes(
          String(body.projectType ?? "").toLowerCase(),
        );
        const firstLine = String(est.description ?? "")
          .split("\n")[0]
          ?.trim()
          .slice(0, 200);
        const createBody: Record<string, unknown> = {
          title: stringOrNull(body.title)?.slice(0, 200) || firstLine || `Estimate ${number}`,
          description: est.description ?? "",
          clientSourceId,
          projectType: flat ? "fixed_price" : "hourly_rate",
          ...(flat ? { fixedPriceAmount: estimateSubtotal(est) } : {}),
          // Hourly projects bill the services' rates when the estimate named services.
          ...(!flat && found.length ? { billingMethod: "service_rate" } : {}),
        };
        checkProjectManager(ctx, createBody);
        const created = createTypedResource(ctx.db, "projects", createBody) as
          | { sourceId?: string }
          | undefined;
        if (!created?.sourceId) throw new OpError(500, "The project couldn't be created");
        id = created.sourceId;
      }
      addProjectServices(ctx, id, found);
      ctx.db
        .update(estimates)
        .set({ projectSourceId: id })
        .where(eq(estimates.sourceId, estimateSourceId))
        .run();
      return id;
    }),
  );

  ctx.services.recordEvent("estimates.convert_to_project", "local-action", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId: estimateSourceId,
    projectSourceId,
    assigned: Boolean(targetId),
  });
  ctx.setStatus(targetId ? 200 : 201);
  return {
    ok: true as const,
    projectSourceId,
    data: getResource(ctx.db, "projects", projectSourceId),
  };
}
