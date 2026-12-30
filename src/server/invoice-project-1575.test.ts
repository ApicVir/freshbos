// #1575 / #1576: an invoice linked to a project from the editor (the same link Assign to Project
// saves), and a blank invoice for a project's client, linked to the project. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});

afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) {
    throw Error(`${method} ${path} ${r.status} ${JSON.stringify(r.json)}`);
  }
  return r.json.data ?? r.json;
}

const LINES = [{ name: "Design", qty: 1, unitCost: 100 }];

async function client(organization: string, poNumber?: string) {
  const c = await api("POST", "resources/clients", {
    organization,
    email: "jane@example.com",
    ...(poNumber ? { poNumber } : {}),
  });
  return String(c.sourceId);
}

async function project(clientSourceId: string, title: string, poNumber?: string) {
  const p = await api("POST", "resources/projects", {
    title,
    clientSourceId,
    projectType: "hourly_rate",
    rate: "100",
    ...(poNumber ? { poNumber } : {}),
  });
  return String(p.sourceId);
}

async function projectInvoiceIds(projectSourceId: string): Promise<string[]> {
  const list = (await api(
    "GET",
    `resources/invoices?projectSourceId=${encodeURIComponent(projectSourceId)}`,
  )) as Array<{ sourceId: string }>;
  return list.map((i) => String(i.sourceId));
}

describe("invoice editor's Project setting (#1575)", () => {
  it("links a new invoice to its client's project and lists it on the project", async () => {
    const cid = await client("Acme Inc.", "PO-100");
    const pid = await project(cid, "Website", "PRJ-1");
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      projectSourceId: pid,
      lines: LINES,
    });
    expect(inv.rawJson.projectSourceId).toBe(pid);
    // The project's PO number, as picking the project suggests in the editor.
    expect(inv.poNumber).toBe("PRJ-1");
    expect(await projectInvoiceIds(pid)).toContain(String(inv.sourceId));
  });

  it("changes and clears an existing invoice's project as Assign to Project does", async () => {
    const cid = await client("Acme Inc.");
    const first = await project(cid, "Website");
    const second = await project(cid, "Logo");
    const inv = await api("POST", "resources/invoices", { clientSourceId: cid, lines: LINES });
    const id = String(inv.sourceId);
    await api("PUT", `resources/invoices/${id}`, { projectSourceId: first });
    expect(await projectInvoiceIds(first)).toContain(id);
    await api("PUT", `resources/invoices/${id}`, { projectSourceId: second });
    expect(await projectInvoiceIds(first)).not.toContain(id);
    expect(await projectInvoiceIds(second)).toContain(id);
    await api("PUT", `resources/invoices/${id}`, { projectSourceId: null });
    expect(await projectInvoiceIds(second)).not.toContain(id);
    const after = await api("GET", `resources/invoices/${id}`);
    expect(after.rawJson.projectSourceId ?? null).toBeNull();
  });

  it("refuses another client's project from the editor's save", async () => {
    const acme = await client("Acme Inc.");
    const globex = await client("Globex Corp.");
    const globexProject = await project(globex, "Globex site");
    const create = await app.request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      projectSourceId: globexProject,
      lines: LINES,
    });
    expect(create.status).toBe(400);
    const inv = await api("POST", "resources/invoices", { clientSourceId: acme, lines: LINES });
    const update = await app.request("PUT", `/api/resources/invoices/${inv.sourceId}`, {
      projectSourceId: globexProject,
    });
    expect(update.status).toBe(400);
    expect(JSON.stringify(update.json)).toMatch(/another client/);
  });
});

describe("blank invoice from a project (#1576)", () => {
  it("saves an invoice with no billed work for the project's client, linked to the project", async () => {
    const cid = await client("Acme Inc.");
    const pid = await project(cid, "Website");
    // What the editor saves for a blank invoice opened from the project: one empty line.
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      projectSourceId: pid,
      lines: [{ name: "Item", qty: 1, unitCost: 0 }],
      status: "draft",
    });
    expect(inv.rawJson.projectSourceId).toBe(pid);
    expect(Number(inv.amount ?? 0)).toBe(0);
    expect(await projectInvoiceIds(pid)).toContain(String(inv.sourceId));
  });
});
