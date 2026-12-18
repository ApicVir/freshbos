// Projects at FreshBooks parity: convert an estimate to a project, the project manager, project
// files, and the project discussion with the invited client (also in the client portal).
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, SESSION_COOKIE_NAME } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

let ipCounter = 0;
const nextIp = () => `10.88.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
const PDF = new TextEncoder().encode("%PDF-1.4\n% Acme Inc. project brief\n%%EOF\n");

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const binding: EmailBinding = {
    send: vi.fn(async () => ({ messageId: "<m@example.com>" })),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });

  for (const [sourceId, organization, email] of [
    ["c-acme", "Acme Inc.", "ap@acme.example.com"],
    ["c-globex", "Globex", "billing@globex.example.com"],
  ]) {
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, email, currencyCode: "USD", rawJson: {} })
      .run();
  }
  t.db
    .insert(schema.services)
    .values({ sourceId: "svc-design", name: "Design", billable: true, rawJson: {} })
    .run();
  t.db
    .insert(schema.estimates)
    .values({
      sourceId: "e1",
      estimateNumber: "E-1",
      clientSourceId: "c-acme",
      status: "sent",
      description: "Website redesign\nPhase one",
      amount: "1130.00",
      discountTotal: "0",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.estimateLines)
    .values([
      {
        estimateSourceId: "e1",
        position: 1,
        name: "design",
        quantity: "10",
        unitCostAmount: "80.00",
        amount: "800.00",
        taxRate1: "13",
        taxAmount1: "104.00",
        rawJson: {},
      },
      {
        estimateSourceId: "e1",
        position: 2,
        name: "Hosting",
        quantity: "1",
        unitCostAmount: "200.00",
        amount: "200.00",
        taxRate1: "13",
        taxAmount1: "26.00",
        rawJson: {},
      },
    ])
    .run();

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    cookie: string | undefined = ownerCookie,
  ) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("Content-Type") ?? "";
    return {
      status: res.status,
      json: (type.includes("json") ? await res.json() : {}) as any,
      text: type.includes("json") ? "" : await res.text(),
    };
  };
  const upload = async (path: string, cookie = ownerCookie) => {
    const form = new FormData();
    form.append("file", new File([PDF as BlobPart], "brief.pdf"));
    const res = await t.app.request(`https://books.example.com${path}`, {
      method: "POST",
      headers: { Cookie: cookie, "CF-Connecting-IP": nextIp() },
      body: form,
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const member = (role: string, assignedProjectIds: string[] = []) => {
    const m = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role, assignedProjectIds },
      { status: "Active" },
    );
    return {
      id: m.userSourceId,
      cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSession(t.sqlite, m.userSourceId).token)}`,
    };
  };
  const portal = (clientSourceId: string, email: string) =>
    `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(t.sqlite, clientSourceId, email).token)}`;
  const createProject = async (body: Record<string, unknown>) => {
    const res = await call("POST", "/api/resources/projects", body);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return String(res.json.data.sourceId);
  };
  const outbox = () => t.db.select().from(schema.notificationEmails).all();
  return { t, call, upload, member, portal, createProject, outbox, ownerCookie };
}

describe("convert an estimate to a project", () => {
  it("creates an hourly project for the estimate's client with its services, and links the estimate", async () => {
    const s = await setup();
    const res = await s.call("POST", "/api/resources/estimates/e1/actions/convert_to_project", {
      projectType: "hourly",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const project = res.json.data;
    expect(project).toMatchObject({
      title: "Website redesign",
      clientSourceId: "c-acme",
      projectType: "hourly_rate",
      billingMethod: "service_rate",
    });
    // The estimate's line "design" matches the Design service; "Hosting" isn't a service.
    expect(project.services.map((ps: any) => ps.serviceSourceId)).toEqual(["svc-design"]);
    const est = s.t.db
      .select()
      .from(schema.estimates)
      .where(eq(schema.estimates.sourceId, "e1"))
      .get();
    expect(est?.projectSourceId).toBe(project.sourceId);

    // One estimate, one project: converting again is refused until it's deleted.
    const again = await s.call(
      "POST",
      "/api/resources/estimates/e1/actions/convert_to_project",
      {},
    );
    expect(again.status).toBe(409);
    expect(again.json.projectSourceId).toBe(project.sourceId);
  });

  it("bills a flat-rate project the estimate's amount before tax", async () => {
    const s = await setup();
    const res = await s.call("POST", "/api/resources/estimates/e1/actions/convert_to_project", {
      projectType: "flat_rate",
      title: "Acme Inc. site",
    });
    expect(res.json.data).toMatchObject({
      title: "Acme Inc. site",
      projectType: "fixed_price",
      fixedPriceAmount: "1000.00",
    });
  });

  it("assigns the estimate to an existing project of the same client only", async () => {
    const s = await setup();
    const acme = await s.createProject({ title: "Retainer work", clientSourceId: "c-acme" });
    const globex = await s.createProject({ title: "Globex app", clientSourceId: "c-globex" });
    const wrong = await s.call("POST", "/api/resources/estimates/e1/actions/convert_to_project", {
      projectSourceId: globex,
    });
    expect(wrong.status).toBe(400);
    const ok = await s.call("POST", "/api/resources/estimates/e1/actions/convert_to_project", {
      projectSourceId: acme,
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.projectSourceId).toBe(acme);
    expect(ok.json.data.services).toHaveLength(1);
    expect(s.t.db.select().from(schema.projects).all()).toHaveLength(2);
  });

  it("sends webhooks for the estimate and the new project", async () => {
    const s = await setup();
    const hook = await s.call("POST", "/api/integrations/webhooks", {
      url: "https://hooks.example.com/freshbos",
      events: ["estimate", "project"],
    });
    expect(hook.status, JSON.stringify(hook.json)).toBe(201);
    const res = await s.call("POST", "/api/resources/estimates/e1/actions/convert_to_project", {});
    const projectId = res.json.projectSourceId;
    const sent = s.t.sqlite
      .prepare("SELECT event_name, object_id FROM webhook_deliveries ORDER BY id")
      .all() as Array<{ event_name: string; object_id: string }>;
    expect(sent.map((d) => `${d.event_name}:${d.object_id}`)).toEqual([
      "estimate.update:e1",
      `project.create:${projectId}`,
    ]);
  });

  it("needs a role that adds projects", async () => {
    const s = await setup();
    const employee = s.member("employee");
    const res = await s.call(
      "POST",
      "/api/resources/estimates/e1/actions/convert_to_project",
      {},
      employee.cookie,
    );
    expect(res.status).toBe(403);
    expect(s.t.db.select().from(schema.projects).all()).toHaveLength(0);
  });
});

describe("project manager", () => {
  it("defaults to whoever creates the project, and can be any active team member", async () => {
    const s = await setup();
    const id = await s.createProject({ title: "Brand refresh", clientSourceId: "c-acme" });
    const created = await s.call("GET", `/api/resources/projects/${id}`);
    const ownerId = created.json.data.projectManagerId;
    expect(ownerId).toBeTruthy();

    const employee = s.member("employee");
    const set = await s.call("PUT", `/api/resources/projects/${id}`, {
      projectManagerId: employee.id,
    });
    expect(set.status, JSON.stringify(set.json)).toBe(200);
    expect(set.json.data.projectManagerId).toBe(employee.id);

    const bad = await s.call("PUT", `/api/resources/projects/${id}`, {
      projectManagerId: "nobody",
    });
    expect(bad.status).toBe(400);
  });

  it("sees the project and its team's time; only owners, admins and managers choose them", async () => {
    const s = await setup();
    const id = await s.createProject({ title: "Brand refresh", clientSourceId: "c-acme" });
    const other = await s.createProject({ title: "Other work", clientSourceId: "c-globex" });
    const pm = s.member("employee");
    const teammate = s.member("contractor", [id]);
    s.t.db
      .insert(schema.timeEntries)
      .values({
        sourceId: "te-1",
        identitySourceId: teammate.id,
        projectSourceId: id,
        clientSourceId: "c-acme",
        duration: 3600,
        startedAt: "2026-12-01T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();

    // Before: the employee sees neither the project nor the teammate's time.
    expect(
      (await s.call("GET", `/api/resources/projects/${id}`, undefined, pm.cookie)).status,
    ).toBe(404);
    await s.call("PUT", `/api/resources/projects/${id}`, { projectManagerId: pm.id });

    expect(
      (await s.call("GET", `/api/resources/projects/${id}`, undefined, pm.cookie)).status,
    ).toBe(200);
    expect(
      (await s.call("GET", `/api/resources/projects/${other}`, undefined, pm.cookie)).status,
    ).toBe(404);
    const time = await s.call("GET", "/api/resources/timeEntries", undefined, pm.cookie);
    expect(time.json.data.map((e: any) => e.sourceId)).toEqual(["te-1"]);
    // Editing a teammate's entry keeps it theirs.
    const edited = await s.call(
      "PUT",
      "/api/resources/timeEntries/te-1",
      { note: "Reviewed" },
      pm.cookie,
    );
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    expect(edited.json.data.identitySourceId).toBe(teammate.id);

    // The project manager can't hand the project to someone else.
    const handOff = await s.call(
      "PUT",
      `/api/resources/projects/${id}`,
      { projectManagerId: teammate.id },
      pm.cookie,
    );
    expect(handOff.status).toBe(403);
  });
});

describe("project files", () => {
  it("uploads, lists, downloads and removes a project's files", async () => {
    const s = await setup();
    const id = await s.createProject({ title: "Brand refresh", clientSourceId: "c-acme" });
    const up = await s.upload(`/api/projects/${id}/files`);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    const fileId = up.json.data.fileSourceId;
    const list = await s.call("GET", `/api/projects/${id}/files`);
    expect(list.json.data).toMatchObject([{ fileSourceId: fileId, filename: "brief.pdf" }]);
    const get = await s.call("GET", `/api/projects/${id}/files/${encodeURIComponent(fileId)}`);
    expect(get.status).toBe(200);
    expect(get.text).toContain("project brief");
    expect(
      (await s.call("DELETE", `/api/projects/${id}/files/${encodeURIComponent(fileId)}`)).status,
    ).toBe(200);
    expect((await s.call("GET", `/api/projects/${id}/files`)).json.data).toEqual([]);
  });

  it("follows project access: employees their projects, contractors view only", async () => {
    const s = await setup();
    const id = await s.createProject({ title: "Brand refresh", clientSourceId: "c-acme" });
    const fileId = (await s.upload(`/api/projects/${id}/files`)).json.data.fileSourceId;
    const outsider = s.member("employee");
    expect(
      (await s.call("GET", `/api/projects/${id}/files`, undefined, outsider.cookie)).status,
    ).toBe(404);
    // Not through the generic files API either.
    expect(
      (
        await s.call(
          "GET",
          `/api/files/${encodeURIComponent(fileId)}/content`,
          undefined,
          outsider.cookie,
        )
      ).status,
    ).toBe(404);
    expect((await s.upload(`/api/projects/${id}/files`, outsider.cookie)).status).toBe(404);

    const contractor = s.member("contractor", [id]);
    expect(
      (await s.call("GET", `/api/projects/${id}/files`, undefined, contractor.cookie)).json.data,
    ).toHaveLength(1);
    expect((await s.upload(`/api/projects/${id}/files`, contractor.cookie)).status).toBe(403);
    expect(
      (
        await s.call(
          "DELETE",
          `/api/projects/${id}/files/${encodeURIComponent(fileId)}`,
          undefined,
          contractor.cookie,
        )
      ).status,
    ).toBe(403);
  });
});

describe("project discussion with the client", () => {
  it("shows invited projects, their files and discussion in the client portal", async () => {
    const s = await setup();
    const id = await s.createProject({
      title: "Brand refresh",
      clientSourceId: "c-acme",
      clientAccess: true,
    });
    const hidden = await s.createProject({ title: "Internal planning", clientSourceId: "c-acme" });
    const fileId = (await s.upload(`/api/projects/${id}/files`)).json.data.fileSourceId;
    const acme = s.portal("c-acme", "ap@acme.example.com");
    const globex = s.portal("c-globex", "billing@globex.example.com");

    const docs = await s.call("GET", "/api/portal/documents", undefined, acme);
    expect(docs.json.data.projects).toMatchObject([
      { id, title: "Brand refresh", files: [{ fileSourceId: fileId, filename: "brief.pdf" }] },
    ]);
    // The file never carries its storage key.
    expect(JSON.stringify(docs.json.data.projects)).not.toContain("uploads/");

    const file = await s.call(
      "GET",
      `/api/portal/projects/${id}/files/${encodeURIComponent(fileId)}`,
      undefined,
      acme,
    );
    expect(file.status).toBe(200);
    expect(file.text).toContain("project brief");

    await s.call("POST", `/api/projects/${id}/comments`, { body: "Kickoff notes are attached." });
    const posted = await s.call(
      "POST",
      `/api/portal/projects/${id}/comments`,
      { body: "Thanks, looks good." },
      acme,
    );
    expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    expect(posted.json.data).toMatchObject([
      { fromClient: false, author: TEST_BUSINESS.name, body: "Kickoff notes are attached." },
      { fromClient: true, author: "Acme Inc.", body: "Thanks, looks good." },
    ]);
    expect(JSON.stringify(posted.json.data)).not.toContain(TEST_OWNER.email);

    // Not invited, another client's, or no sign-in: like an unknown project.
    for (const [path, cookie] of [
      [`/api/portal/projects/${hidden}/comments`, acme],
      [`/api/portal/projects/${id}/comments`, globex],
      [`/api/portal/projects/nope/comments`, acme],
    ] as const) {
      expect((await s.call("GET", path, undefined, cookie)).status).toBe(404);
      expect((await s.call("POST", path, { body: "Hi" }, cookie)).status).toBe(404);
    }
    expect((await s.call("GET", `/api/portal/projects/${id}/comments`, undefined, "")).status).toBe(
      401,
    );
    expect(
      (
        await s.call(
          "GET",
          `/api/portal/projects/${id}/files/${encodeURIComponent(fileId)}`,
          undefined,
          globex,
        )
      ).status,
    ).toBe(404);
    // A staff session doesn't open the portal.
    expect(
      (await s.call("GET", `/api/portal/projects/${id}/comments`, undefined, s.ownerCookie)).status,
    ).toBe(401);
  });

  it("emails the invited client about the team's posts and the owners about the client's", async () => {
    const s = await setup();
    const id = await s.createProject({ title: "Brand refresh", clientSourceId: "c-acme" });
    // Not invited yet: the team's post emails no one.
    await s.call("POST", `/api/projects/${id}/comments`, { body: "Internal draft" });
    expect(s.outbox()).toHaveLength(0);

    await s.call("PUT", `/api/resources/projects/${id}`, { clientAccess: true });
    await s.call("POST", `/api/projects/${id}/comments`, { body: "First mockups are ready." });
    const [toClient] = s.outbox();
    expect(toClient).toMatchObject({
      kind: "comment_reply",
      recipient: "client",
      toEmail: "ap@acme.example.com",
      subject: `${TEST_BUSINESS.name} posted in project Brand refresh`,
    });
    expect(toClient.body).toContain("First mockups are ready.");
    expect(toClient.body).toContain("https://books.example.com/portal");

    const acme = s.portal("c-acme", "ap@acme.example.com");
    await s.call("POST", `/api/portal/projects/${id}/comments`, { body: "Love them!" }, acme);
    const toOwner = s.outbox().find((m) => m.recipient === "owner");
    expect(toOwner).toMatchObject({
      kind: "client_comment",
      toEmail: TEST_OWNER.email,
      subject: "Acme Inc. posted in project Brand refresh",
    });
    expect(toOwner?.body).toContain(`https://books.example.com/projects/${id}`);
  });

  it("lets team members who see the project post; others get a 404", async () => {
    const s = await setup();
    const id = await s.createProject({ title: "Brand refresh", clientSourceId: "c-acme" });
    const assigned = s.member("employee", [id]);
    const outsider = s.member("contractor");
    const res = await s.call(
      "POST",
      `/api/projects/${id}/comments`,
      { body: "Uploaded the logo files." },
      assigned.cookie,
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data[0]).toMatchObject({ fromClient: false, author: "employee" });
    expect(
      (await s.call("GET", `/api/projects/${id}/comments`, undefined, outsider.cookie)).status,
    ).toBe(404);
  });
});
