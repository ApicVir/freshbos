// #1556: a PO number on a client and on a project, copied onto their new invoices, estimates and
// recurring templates. The project's wins over the client's, and a PO number the request sends
// (even an empty one) is kept. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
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

async function client(poNumber?: string) {
  const c = await api("POST", "resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
    ...(poNumber !== undefined ? { poNumber } : {}),
  });
  return String(c.sourceId);
}

async function project(clientSourceId: string, poNumber?: string) {
  const p = await api("POST", "resources/projects", {
    title: "Website",
    clientSourceId,
    projectType: "hourly_rate",
    rate: "100",
    ...(poNumber !== undefined ? { poNumber } : {}),
  });
  return String(p.sourceId);
}

function addTime(sourceId: string, projectSourceId: string, clientSourceId: string) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      clientSourceId,
      duration: 3600,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
    })
    .run();
}

describe("client and project PO numbers (#1556)", () => {
  it("stores a client's PO number, and an update keeps or clears it", async () => {
    const id = await client("PO-100");
    expect((await api("GET", `resources/clients/${id}`)).poNumber).toBe("PO-100");
    // An update that doesn't send it keeps it.
    await api("PUT", `resources/clients/${id}`, { organization: "Acme Inc." });
    expect((await api("GET", `resources/clients/${id}`)).poNumber).toBe("PO-100");
    await api("PUT", `resources/clients/${id}`, { po_number: "PO-200" });
    const updated = await api("GET", `resources/clients/${id}`);
    expect(updated.poNumber).toBe("PO-200");
    expect(updated.rawJson.po_number).toBe("PO-200");
    await api("PUT", `resources/clients/${id}`, { poNumber: "" });
    expect((await api("GET", `resources/clients/${id}`)).poNumber).toBeNull();
  });

  it("stores a project's PO number, and an update keeps or clears it", async () => {
    const pid = await project(await client(), "PRJ-1");
    expect((await api("GET", `resources/projects/${pid}`)).poNumber).toBe("PRJ-1");
    const listed = (await api("GET", "resources/projects")) as Array<Record<string, unknown>>;
    expect(listed.find((p) => p.sourceId === pid)?.poNumber).toBe("PRJ-1");
    await api("PUT", `resources/projects/${pid}`, { title: "Website v2" });
    expect((await api("GET", `resources/projects/${pid}`)).poNumber).toBe("PRJ-1");
    await api("PUT", `resources/projects/${pid}`, { poNumber: null });
    expect((await api("GET", `resources/projects/${pid}`)).poNumber).toBeNull();
  });

  it("gives a new invoice, estimate and recurring template the client's PO number", async () => {
    const cid = await client("PO-100");
    const inv = await api("POST", "resources/invoices", { clientSourceId: cid, lines: LINES });
    expect(inv.poNumber).toBe("PO-100");
    const est = await api("POST", "resources/estimates", { clientSourceId: cid, lines: LINES });
    expect(est.poNumber).toBe("PO-100");
    const tpl = await api("POST", "resources/recurringProfiles", {
      clientSourceId: cid,
      frequency: "monthly",
      nextDate: "2099-01-01",
      lines: LINES,
    });
    expect(tpl.poNumber).toBe("PO-100");
  });

  it("keeps a PO number the request sends, an empty one included", async () => {
    const cid = await client("PO-100");
    const typed = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      poNumber: "TYPED-7",
      lines: LINES,
    });
    expect(typed.poNumber).toBe("TYPED-7");
    const cleared = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      poNumber: "",
      lines: LINES,
    });
    expect(cleared.poNumber).toBeNull();
    const estimate = await api("POST", "resources/estimates", {
      clientSourceId: cid,
      po_number: "TYPED-8",
      lines: LINES,
    });
    expect(estimate.poNumber).toBe("TYPED-8");
  });

  it("uses the project's PO number ahead of the client's", async () => {
    const cid = await client("PO-100");
    const pid = await project(cid, "PRJ-1");
    const inv = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      projectSourceId: pid,
      lines: LINES,
    });
    expect(inv.poNumber).toBe("PRJ-1");
    // Lines that bill one project count as the project's invoice too.
    const fromLines = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      lines: [{ ...LINES[0], projectSourceId: pid }],
    });
    expect(fromLines.poNumber).toBe("PRJ-1");
    // A project without one falls back to the client's.
    const bare = await project(cid);
    const fallback = await api("POST", "resources/invoices", {
      clientSourceId: cid,
      projectSourceId: bare,
      lines: LINES,
    });
    expect(fallback.poNumber).toBe("PO-100");
  });

  it("puts the project's PO number on an invoice generated from the project's time", async () => {
    const cid = await client("PO-100");
    const pid = await project(cid, "PRJ-1");
    addTime("t-1", pid, cid);
    const r = await app.request("POST", `/api/resources/projects/${pid}/actions/generate_invoice`, {
      currencyCode: "USD",
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = String(r.json.invoiceSourceId ?? r.json.data?.sourceId);
    expect((await api("GET", `resources/invoices/${id}`)).poNumber).toBe("PRJ-1");
  });

  it("leaves documents without one when neither the client nor the project has one", async () => {
    const cid = await client();
    const inv = await api("POST", "resources/invoices", { clientSourceId: cid, lines: LINES });
    expect(inv.poNumber).toBeNull();
  });
});
